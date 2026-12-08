use serde::Deserialize;
use std::path::PathBuf;
use std::time::Duration;

// The spec `rift mount` writes. Every field is required: the CLI owns every default (packages/shared/src/mount-spec.ts).

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Spec {
    pub version: u32,
    pub api: String,
    pub insecure: bool,
    pub space: String,
    pub branch: String,
    pub principal: String,
    pub mountpoint: PathBuf,
    pub writable: bool,
    pub read_only_reason: Option<String>,
    pub credentials: CredentialSpec,
    pub dirs: Dirs,
    pub rule_files: Vec<String>,
    pub tree_page_size: u32,
    pub changes_page_size: u32,
    pub settings: Settings,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CredentialSpec {
    pub source: CredentialSource,
    pub env_var: String,
    pub config_dir: PathBuf,
    pub service: String,
    pub secret_tool: String,
    pub account_slot: String,
    pub refresh_slot: String,
    pub agent_slots: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CredentialSource {
    Env,
    Account,
    Agent,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Dirs {
    pub cache: PathBuf,
    pub state: PathBuf,
    pub run: PathBuf,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub poll_ms: u64,
    pub poll_backoff_max_ms: u64,
    pub kernel_ttl_ms: u64,
    pub cache_bytes: u64,
    pub cache_low_water_percent: u64,
    pub workers: usize,
    pub api_timeout_ms: u64,
    pub transfer_timeout_ms: u64,
    pub uncached_read_timeout_ms: u64,
    pub download_attempts: u32,
    pub merge_attempts: u32,
    pub merge_max_bytes: u64,
    pub binary_probe_bytes: usize,
    pub max_file_bytes: u64,
    pub unsent_retry_ms: Vec<u64>,
    pub autocommit_delay_ms: u64,
    pub autocommit_retry_ms: u64,
    pub commit_message: String,
    pub conflict_label: String,
    pub junk_patterns: Vec<String>,
    pub file_mode: u16,
    pub dir_mode: u16,
    pub session_renew_seconds: u64,
    pub status_list_max: usize,
}

impl Settings {
    pub fn poll(&self) -> Duration {
        Duration::from_millis(self.poll_ms)
    }

    pub fn kernel_ttl(&self) -> Duration {
        Duration::from_millis(self.kernel_ttl_ms)
    }

    // Wait before retry number `attempt` (0-based); the last configured wait repeats.
    pub fn unsent_wait(&self, attempt: usize) -> Duration {
        let last = self.unsent_retry_ms.len().saturating_sub(1);
        Duration::from_millis(self.unsent_retry_ms[attempt.min(last)])
    }
}

const SPEC_VERSION: u32 = 1;

impl Spec {
    pub fn parse(text: &str) -> Result<Spec, String> {
        let spec: Spec = serde_json::from_str(text).map_err(|e| format!("mount spec: {e}"))?;
        if spec.version != SPEC_VERSION {
            return Err(format!("mount spec version {} is not {SPEC_VERSION}", spec.version));
        }
        if spec.settings.unsent_retry_ms.is_empty() || spec.rule_files.is_empty() {
            return Err("mount spec: unsent_retry_ms and rule_files must not be empty".into());
        }
        if !spec.insecure && !spec.api.starts_with("https://") {
            return Err("mount spec: the API address must be https:// unless insecure is set".into());
        }
        Ok(spec)
    }
}
