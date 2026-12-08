use crate::error::{Error, Result};
use crate::spec::{CredentialSource, CredentialSpec, Spec};
use serde::Deserialize;
use std::collections::HashMap;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use url::Url;

// Finds the credential the way the CLI does (packages/cli/src/config.ts, cli/context.ts) and turns it into the bearer
// token for each request. It reads secrets and never writes one; a refreshed token lives in memory only.

const SESSION_PATH: &str = "/v1/agent/session";
const REFRESH_PATH: &str = "/v1/auth/refresh";
const SLOT_SEPARATOR: char = '|';

#[derive(Deserialize)]
struct SessionBody {
    session_token: String,
    expires_in: u64,
}

#[derive(Deserialize)]
struct RefreshBody {
    access_token: String,
}

struct Held {
    token: Option<String>,
    ends_at: Option<Instant>,
}

pub struct Credentials {
    spec: CredentialSpec,
    api: String,
    http: ureq::Agent,
    renew_margin: Duration,
    held: Mutex<Held>,
}

// One spelling of an API address: normalised host, no trailing slash. Same rule as `canonicalApi` in config.ts.
pub fn canonical_api(api: &str) -> String {
    match Url::parse(api) {
        Ok(url) => url.to_string().trim_end_matches('/').to_string(),
        Err(_) => api.trim().trim_end_matches('/').to_string(),
    }
}

impl Credentials {
    pub fn new(spec: &Spec, http: ureq::Agent) -> Credentials {
        Credentials {
            spec: spec.credentials.clone(),
            api: canonical_api(&spec.api),
            http,
            renew_margin: Duration::from_secs(spec.settings.session_renew_seconds),
            held: Mutex::new(Held { token: None, ends_at: None }),
        }
    }

    pub fn token(&self) -> Result<String> {
        let mut held = self.held.lock().map_err(|_| Error::other("credential lock poisoned"))?;
        if let Some(token) = &held.token {
            let fresh = held.ends_at.map_or(true, |end| Instant::now() + self.renew_margin < end);
            if fresh {
                return Ok(token.clone());
            }
        }
        self.acquire(&mut held, false)
    }

    // The server refused the token: get another, re-reading the store first so a rotated key or a CLI refresh is found.
    pub fn renew(&self) -> Result<String> {
        let mut held = self.held.lock().map_err(|_| Error::other("credential lock poisoned"))?;
        self.acquire(&mut held, true)
    }

    fn acquire(&self, held: &mut Held, refused: bool) -> Result<String> {
        let (token, ends_at) = match self.spec.source {
            CredentialSource::Env => {
                let key = std::env::var(&self.spec.env_var).ok().filter(|k| !k.is_empty());
                self.mint(&key.ok_or_else(|| Error::Denied(format!("{} is not set", self.spec.env_var)))?)?
            }
            CredentialSource::Agent => {
                let key = self.spec.agent_slots.iter().find_map(|slot| self.load_secret(slot));
                self.mint(&key.ok_or_else(|| Error::Denied("no agent key stored on this machine".into()))?)?
            }
            CredentialSource::Account => self.account_token(held.token.as_deref(), refused)?,
        };
        held.token = Some(token.clone());
        held.ends_at = ends_at;
        Ok(token)
    }

    fn account_token(&self, refused_token: Option<&str>, refused: bool) -> Result<(String, Option<Instant>)> {
        let stored = self.load_secret(&self.spec.account_slot).ok_or_else(|| Error::Denied("not signed in".into()))?;
        // A stored token that differs from the refused one was renewed by another command already.
        if !refused || refused_token != Some(stored.as_str()) {
            return Ok((stored, None));
        }
        let refresh = self.load_secret(&self.spec.refresh_slot).ok_or_else(|| Error::Denied("your sign-in has ended".into()))?;
        let body: RefreshBody = self.post(REFRESH_PATH, None, serde_json::json!({ "refresh_token": refresh }))?;
        Ok((body.access_token, None))
    }

    fn mint(&self, key: &str) -> Result<(String, Option<Instant>)> {
        let body: SessionBody = self.post(SESSION_PATH, Some(key), serde_json::json!({}))?;
        Ok((body.session_token, Some(Instant::now() + Duration::from_secs(body.expires_in))))
    }

    fn post<T: for<'de> Deserialize<'de>>(&self, path: &str, bearer: Option<&str>, body: serde_json::Value) -> Result<T> {
        let mut request = self.http.post(&format!("{}{path}", self.api));
        if let Some(token) = bearer {
            request = request.set("Authorization", &format!("Bearer {token}"));
        }
        match request.send_json(body) {
            Ok(response) => response.into_json().map_err(|e| Error::Net(e.to_string())),
            Err(ureq::Error::Status(status, _)) if status == 401 || status == 403 => Err(Error::Denied(format!("credential refused (HTTP {status})"))),
            Err(ureq::Error::Status(status, _)) => Err(Error::Api { status, code: "internal".into(), message: format!("HTTP {status}"), staged: vec![] }),
            Err(e) => Err(Error::Net(e.to_string())),
        }
    }

    // Keychain first, then credentials.json, over every name the slot may be stored under.
    fn load_secret(&self, slot: &str) -> Option<String> {
        let file = self.read_file();
        self.names(slot, &file).into_iter().find_map(|name| self.keychain(&name).or_else(|| file.get(&name).cloned()))
    }

    fn names(&self, slot: &str, file: &HashMap<String, String>) -> Vec<String> {
        let suffix = format!("{SLOT_SEPARATOR}{slot}");
        let canonical = format!("{}{suffix}", self.api);
        let mut names = vec![canonical.clone()];
        for key in file.keys() {
            let same = key.strip_suffix(&suffix).is_some_and(|api| canonical_api(api) == self.api);
            if same && *key != canonical {
                names.push(key.clone());
            }
        }
        names
    }

    fn read_file(&self) -> HashMap<String, String> {
        std::fs::read_to_string(self.spec.config_dir.join("credentials.json"))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    fn keychain(&self, name: &str) -> Option<String> {
        let out = Command::new(&self.spec.secret_tool)
            .args(["lookup", "service", &self.spec.service, "account", name])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        let text = String::from_utf8(out.stdout).ok()?;
        let text = text.trim();
        (out.status.success() && !text.is_empty()).then(|| text.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_drops_the_trailing_slash_and_lowercases_the_host() {
        assert_eq!(canonical_api("https://API.Rift.gripe/"), "https://api.rift.gripe");
        assert_eq!(canonical_api("https://api.rift.gripe"), "https://api.rift.gripe");
    }
}
