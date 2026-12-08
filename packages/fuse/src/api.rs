use crate::creds::Credentials;
use crate::error::{Error, Result};
use crate::spec::Spec;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::sync::Arc;
use std::time::Duration;

// The Rift API as the mount uses it. Paths are the wire protocol; every tunable comes from the spec.

const WORKSPACE_PREFIX: &str = "/v1/ws";
const STATUS_UNAUTHORIZED: u16 = 401;
const STATUS_GONE: u16 = 410;
const CODE_RESYNC: &str = "resync";

#[derive(Debug, Clone, Deserialize)]
pub struct TreeEntry {
    pub path: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub size_bytes: Option<u64>,
    pub checksum: Option<String>,
    pub mtime: Option<i64>,
}

#[derive(Deserialize)]
struct TreePage {
    results: Vec<TreeEntry>,
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
struct BranchView {
    name: String,
    commit_id: String,
}

#[derive(Deserialize)]
struct BranchList {
    results: Vec<BranchView>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Download {
    pub url: Option<String>,
    pub checksum: Option<String>,
    pub size_bytes: Option<u64>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
struct DownloadList {
    results: Vec<Download>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UploadTarget {
    pub url: String,
    pub upload_id: String,
}

#[derive(Deserialize)]
struct UploadList {
    results: Vec<UploadTarget>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChangeEntry {
    pub path: String,
    pub op: String,
    pub checksum: Option<String>,
    pub size_bytes: Option<u64>,
    pub mtime: Option<f64>,
}

#[derive(Debug, Deserialize)]
pub struct ChangePage {
    pub head: String,
    pub results: Vec<ChangeEntry>,
    pub next_cursor: Option<String>,
}

#[derive(Deserialize)]
struct LinkResults {
    results: Vec<LinkResult>,
}

#[derive(Deserialize)]
struct LinkResult {
    status: String,
    message: Option<String>,
}

#[derive(Deserialize)]
struct ErrorBody {
    code: String,
    message: String,
    staged: Option<Vec<String>>,
}

// What a conditional write found: the precondition held, or the server's copy had changed.
#[derive(Debug, PartialEq, Eq)]
pub enum Linked {
    Done,
    Changed,
}

// `absent` means create only; a checksum means replace only that version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IfMatch {
    Absent,
    Md5(String),
}

const ABSENT: &str = "absent";

impl IfMatch {
    fn wire(&self) -> &str {
        match self {
            IfMatch::Absent => ABSENT,
            IfMatch::Md5(md5) => md5,
        }
    }
}

#[derive(Serialize)]
pub struct Expected<'a> {
    pub path: &'a str,
    pub checksum: Option<&'a str>,
}

pub struct Api {
    api: ureq::Agent,
    transfer: ureq::Agent,
    download: ureq::Agent,
    base: String,
    branch: String,
    creds: Arc<Credentials>,
    tree_page: u32,
    changes_page: u32,
}

fn agent(connect: u64, io: u64) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_millis(connect))
        .timeout_read(Duration::from_millis(io))
        .timeout_write(Duration::from_millis(io))
        .build()
}

impl Api {
    pub fn new(spec: &Spec) -> Api {
        let s = &spec.settings;
        let api = agent(s.api_timeout_ms, s.api_timeout_ms);
        let creds = Arc::new(Credentials::new(spec, api.clone()));
        let base = format!("{}{WORKSPACE_PREFIX}/{}", crate::creds::canonical_api(&spec.api), encode(&spec.space));
        Api {
            api,
            transfer: agent(s.api_timeout_ms, s.transfer_timeout_ms),
            download: agent(s.uncached_read_timeout_ms, s.uncached_read_timeout_ms),
            base,
            branch: spec.branch.clone(),
            creds,
            tree_page: spec.tree_page_size,
            changes_page: spec.changes_page_size,
        }
    }

    // One call. A 401 gets one new token and one retry; a second 401 is a refusal.
    fn json<T: DeserializeOwned>(&self, method: &str, path: &str, query: &[(&str, &str)], body: Option<serde_json::Value>) -> Result<T> {
        let mut token = self.creds.token()?;
        for retried in [false, true] {
            match self.send(method, path, query, &body, &token) {
                Ok(response) => return response.into_json().map_err(|e| Error::Net(e.to_string())),
                Err(ureq::Error::Status(STATUS_UNAUTHORIZED, _)) => {
                    if retried {
                        return Err(Error::Denied("the server refused this credential".into()));
                    }
                    token = self.creds.renew()?;
                }
                Err(ureq::Error::Status(status, response)) => return Err(api_error(status, response)),
                Err(e) => return Err(Error::Net(e.to_string())),
            }
        }
        Err(Error::Denied("the server refused this credential".into()))
    }

    fn send(&self, method: &str, path: &str, query: &[(&str, &str)], body: &Option<serde_json::Value>, token: &str) -> std::result::Result<ureq::Response, ureq::Error> {
        let mut request = self.api.request(method, &format!("{}{path}", self.base)).set("Authorization", &format!("Bearer {token}"));
        for (key, value) in query {
            request = request.query(key, value);
        }
        match body {
            Some(value) => request.send_json(value.clone()),
            None => request.call(),
        }
    }

    // The branch's last commit, or None when the branch does not exist.
    pub fn branch_head(&self) -> Result<Option<String>> {
        let list: BranchList = self.json("GET", "/branches", &[("name", &self.branch)], None)?;
        Ok(list.results.into_iter().find(|b| b.name == self.branch).map(|b| b.commit_id))
    }

    pub fn tree(&self) -> Result<Vec<TreeEntry>> {
        let limit = self.tree_page.to_string();
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let mut query = vec![("ref", self.branch.as_str()), ("path", ""), ("recursive", "true"), ("limit", limit.as_str())];
            if let Some(c) = &cursor {
                query.push(("cursor", c));
            }
            let page: TreePage = self.json("GET", "/tree", &query, None)?;
            out.extend(page.results.into_iter().filter(|e| e.kind == "object"));
            match page.next_cursor {
                Some(next) => cursor = Some(next),
                None => return Ok(out),
            }
        }
    }

    // None when the path is not on the branch (deleted).
    pub fn download_of(&self, path: &str) -> Result<Option<Download>> {
        let body = serde_json::json!({ "ref": self.branch, "paths": [path] });
        let list: DownloadList = self.json("POST", "/download-urls", &[], Some(body))?;
        let found = list.results.into_iter().next().ok_or_else(|| Error::other("download-urls answered nothing"))?;
        Ok(if found.error.is_some() { None } else { Some(found) })
    }

    // A presigned GET. It carries no Authorization header.
    pub fn open_download(&self, url: &str) -> Result<Box<dyn Read + Send>> {
        match self.download.get(url).call() {
            Ok(response) => Ok(response.into_reader()),
            Err(ureq::Error::Status(status, response)) => Err(api_error(status, response)),
            Err(e) => Err(Error::Net(e.to_string())),
        }
    }

    pub fn upload_target(&self, path: &str) -> Result<UploadTarget> {
        let body = serde_json::json!({ "branch": self.branch, "paths": [path] });
        let list: UploadList = self.json("POST", "/upload-urls", &[], Some(body))?;
        list.results.into_iter().next().ok_or_else(|| Error::other("upload-urls answered nothing"))
    }

    pub fn put_bytes(&self, url: &str, file: &mut File, size: u64) -> Result<()> {
        file.seek(SeekFrom::Start(0))?;
        let reader = file.try_clone()?.take(size);
        match self.transfer.put(url).set("Content-Length", &size.to_string()).send(reader) {
            Ok(_) => Ok(()),
            Err(ureq::Error::Status(status, response)) => Err(api_error(status, response)),
            Err(e) => Err(Error::Net(e.to_string())),
        }
    }

    pub fn link(&self, path: &str, target: &UploadTarget, md5: &str, size: u64, if_match: Option<&IfMatch>) -> Result<Linked> {
        let mut put = serde_json::json!({ "upload_id": target.upload_id, "path": path, "checksum": md5, "size": size });
        if let Some(m) = if_match {
            put["if_match"] = m.wire().into();
        }
        let body = serde_json::json!({ "branch": self.branch, "puts": [put], "deletes": [] });
        let results: LinkResults = match self.json("POST", "/link-batch", &[], Some(body)) {
            Err(e) if e.is_precondition() => return Ok(Linked::Changed),
            other => other?,
        };
        let result = results.results.into_iter().next().ok_or_else(|| Error::other("link-batch answered nothing"))?;
        match result.status.as_str() {
            "ok" => Ok(Linked::Done),
            "conflict" => Ok(Linked::Changed),
            other => Err(Error::other(format!("link {path}: {other} {}", result.message.unwrap_or_default()))),
        }
    }

    // Done also when the path is already gone. Changed when its checksum is not `if_match`.
    pub fn delete(&self, path: &str, if_match: &str) -> Result<Linked> {
        let query = [("branch", self.branch.as_str()), ("path", path), ("if_match", if_match)];
        match self.json::<serde_json::Value>("DELETE", "/object", &query, None) {
            Ok(_) => Ok(Linked::Done),
            Err(e) if e.is_precondition() => Ok(Linked::Changed),
            Err(e) if e.is_not_found() => Ok(Linked::Done),
            Err(e) => Err(e),
        }
    }

    pub fn copy(&self, from: &str, to: &str, to_if_match: &IfMatch) -> Result<Linked> {
        let body = serde_json::json!({ "src_ref": self.branch, "src_path": from, "branch": self.branch, "path": to, "dst_if_match": to_if_match.wire() });
        match self.json::<serde_json::Value>("POST", "/copy", &[], Some(body)) {
            Ok(_) => Ok(Linked::Done),
            Err(e) if e.is_precondition() => Ok(Linked::Changed),
            Err(e) => Err(e),
        }
    }

    pub fn changes_since(&self, since: &str, cursor: Option<&str>) -> Result<ChangePage> {
        let limit = self.changes_page.to_string();
        let mut query = vec![("branch", self.branch.as_str()), ("since", since), ("limit", limit.as_str())];
        if let Some(c) = cursor {
            query.push(("cursor", c));
        }
        match self.json("GET", "/changes-since", &query, None) {
            Err(Error::Api { status: STATUS_GONE, .. }) => Err(Error::Resync),
            Err(Error::Api { code, .. }) if code == CODE_RESYNC => Err(Error::Resync),
            other => other,
        }
    }

    pub fn commit(&self, message: &str, expect: &[Expected]) -> Result<()> {
        let body = serde_json::json!({ "branch": self.branch, "message": message, "expect": expect });
        self.json::<serde_json::Value>("POST", "/commit", &[], Some(body)).map(|_| ())
    }
}

fn read_error(response: ureq::Response) -> Option<ErrorBody> {
    response.into_json().ok()
}

fn api_error(status: u16, response: ureq::Response) -> Error {
    match read_error(response) {
        Some(body) => Error::Api { status, code: body.code, message: body.message, staged: body.staged.unwrap_or_default() },
        None => Error::Api { status, code: "internal".into(), message: format!("HTTP {status}"), staged: vec![] },
    }
}

// Percent-encodes a path segment.
fn encode(segment: &str) -> String {
    let mut out = String::new();
    for byte in segment.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}
