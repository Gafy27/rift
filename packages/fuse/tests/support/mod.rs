use md5::{Digest, Md5};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

// A stub of the Rift API and a helper that mounts rift-fuse against it, so the mount runs end to end without a server.

pub const SPACE: &str = "team";
pub const BRANCH: &str = "work";
pub const HEAD: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KEY_VAR: &str = "RIFT_TEST_KEY";

pub fn md5_hex(bytes: &[u8]) -> String {
    hex::encode(Md5::digest(bytes))
}

#[derive(Default)]
pub struct Server {
    pub files: BTreeMap<String, Vec<u8>>,
    uploads: HashMap<String, Vec<u8>>,
    pub staged: BTreeMap<String, Option<String>>,
    pub commits: Vec<Value>,
    pub calls: Vec<String>,
    pub foreign: Vec<String>,
    // Paths whose reported checksum is not the md5 of their bytes.
    pub lie_about: Vec<String>,
    pub offline: bool,
    // The server has no /changes-since route.
    pub no_changes_since: bool,
    next: u64,
}

pub type Shared = Arc<Mutex<Server>>;

fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() + 0 {
            if let Ok(v) = u8::from_str_radix(&text[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn query(url: &str) -> HashMap<String, String> {
    let q = url.split_once('?').map_or("", |(_, q)| q);
    q.split('&').filter_map(|p| p.split_once('=')).map(|(k, v)| (decode(k), decode(v))).collect()
}

fn reply(request: tiny_http::Request, status: u16, body: Value) {
    let header = tiny_http::Header::from_bytes("Content-Type", "application/json").unwrap();
    let _ = request.respond(tiny_http::Response::from_string(body.to_string()).with_status_code(status).with_header(header));
}

fn error(request: tiny_http::Request, status: u16, code: &str, extra: Value) {
    let mut body = json!({ "code": code, "message": code });
    if let Value::Object(map) = extra {
        for (k, v) in map {
            body[k] = v;
        }
    }
    reply(request, status, body);
}

pub fn start(files: &[(&str, &str)]) -> (Shared, String) {
    let http = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let base = format!("http://{}", http.server_addr().to_ip().unwrap());
    let state: Shared = Arc::new(Mutex::new(Server::default()));
    for (path, text) in files {
        state.lock().unwrap().files.insert(path.to_string(), text.as_bytes().to_vec());
    }
    let (shared, root) = (state.clone(), base.clone());
    thread::spawn(move || {
        for request in http.incoming_requests() {
            handle(&shared, &root, request);
        }
    });
    (state, base)
}

fn claimed(s: &Server, path: &str, bytes: &[u8]) -> String {
    if s.lie_about.iter().any(|p| p == path) { "0".repeat(32) } else { md5_hex(bytes) }
}

fn handle(state: &Shared, base: &str, mut request: tiny_http::Request) {
    let url = request.url().to_string();
    let method = request.method().to_string();
    let path = url.split('?').next().unwrap_or("").to_string();
    let q = query(&url);
    let mut body = Vec::new();
    let _ = request.as_reader().read_to_end(&mut body);
    let mut s = state.lock().unwrap();
    if s.offline && !path.starts_with("/blob/") {
        drop(s);
        return reply(request, 503, json!({ "code": "internal", "message": "offline" }));
    }
    let route = path.strip_prefix(&format!("/v1/ws/{SPACE}")).unwrap_or(&path).to_string();
    s.calls.push(format!("{method} {route}"));
    let json_body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    match (method.as_str(), route.as_str()) {
        ("POST", "/v1/agent/session") => reply(request, 200, json!({ "session_token": "rst_stub", "expires_in": 3600 })),
        ("GET", "/branches") => reply(request, 200, json!({ "results": [{ "name": BRANCH, "commit_id": HEAD }] })),
        ("GET", "/tree") => {
            let results: Vec<Value> = s.files.iter().map(|(p, b)| json!({ "path": p, "type": "object", "size_bytes": b.len(), "checksum": claimed(&s, p, b), "mtime": 1000 })).collect();
            reply(request, 200, json!({ "ref": BRANCH, "prefix": "", "results": results, "next_cursor": null }))
        }
        ("POST", "/download-urls") => {
            let results: Vec<Value> = json_body["paths"].as_array().unwrap().iter().map(|p| {
                let p = p.as_str().unwrap();
                match s.files.get(p) {
                    Some(b) => json!({ "path": p, "url": format!("{base}/blob/{}", p.replace('/', "%2F")), "expires_at": 0, "checksum": claimed(&s, p, b), "size_bytes": b.len() }),
                    None => json!({ "path": p, "error": "not_found" }),
                }
            }).collect();
            reply(request, 200, json!({ "results": results }))
        }
        ("GET", p) if p.starts_with("/blob/") => {
            let name = decode(&p["/blob/".len()..]);
            match s.files.get(&name) {
                Some(b) => {
                    let bytes = b.clone();
                    drop(s);
                    let _ = request.respond(tiny_http::Response::from_data(bytes));
                }
                None => reply(request, 404, json!({})),
            }
        }
        ("POST", "/upload-urls") => {
            let results: Vec<Value> = json_body["paths"].as_array().unwrap().iter().map(|p| {
                s.next += 1;
                let id = format!("up{}", s.next);
                json!({ "path": p, "url": format!("{base}/up/{id}"), "method": "PUT", "expires_at": 0, "upload_id": id })
            }).collect();
            reply(request, 200, json!({ "results": results }))
        }
        ("PUT", p) if p.starts_with("/up/") => {
            s.uploads.insert(p["/up/".len()..].to_string(), body);
            reply(request, 200, json!({}))
        }
        ("POST", "/link-batch") => {
            let mut results = Vec::new();
            for put in json_body["puts"].as_array().unwrap() {
                let path = put["path"].as_str().unwrap().to_string();
                let held = s.files.get(&path).map(|b| md5_hex(b));
                let ok = match put["if_match"].as_str() {
                    None => true,
                    Some("absent") => held.is_none(),
                    Some(md5) => held.as_deref() == Some(md5),
                };
                let status = if ok {
                    let bytes = s.uploads.remove(put["upload_id"].as_str().unwrap()).unwrap_or_default();
                    s.staged.insert(path.clone(), Some(md5_hex(&bytes)));
                    s.files.insert(path.clone(), bytes);
                    "ok"
                } else {
                    "conflict"
                };
                results.push(json!({ "path": path, "op": "put", "status": status }));
            }
            reply(request, 200, json!({ "results": results }))
        }
        ("DELETE", "/object") => {
            let path = q["path"].clone();
            match s.files.get(&path).map(|b| md5_hex(b)) {
                None => error(request, 404, "not_found", json!({})),
                Some(md5) if q.get("if_match").is_some_and(|m| *m != md5) => error(request, 412, "precondition_failed", json!({})),
                Some(_) => {
                    s.files.remove(&path);
                    s.staged.insert(path, None);
                    reply(request, 200, json!({ "deleted": true }))
                }
            }
        }
        ("POST", "/copy") => {
            let (from, to) = (json_body["src_path"].as_str().unwrap().to_string(), json_body["path"].as_str().unwrap().to_string());
            if json_body["dst_if_match"] == "absent" && s.files.contains_key(&to) {
                return error(request, 412, "precondition_failed", json!({}));
            }
            let bytes = s.files.get(&from).cloned().unwrap_or_default();
            s.staged.insert(to.clone(), Some(md5_hex(&bytes)));
            s.files.insert(to, bytes);
            reply(request, 200, json!({}))
        }
        ("GET", "/changes-since") if s.no_changes_since => error(request, 404, "not_found", json!({})),
        ("GET", "/changes-since") => reply(request, 200, json!({ "head": HEAD, "results": [], "next_cursor": null })),
        ("POST", "/commit") => {
            let expect: BTreeMap<String, Option<String>> = json_body["expect"].as_array().unwrap().iter().map(|e| (e["path"].as_str().unwrap().to_string(), e["checksum"].as_str().map(str::to_string))).collect();
            let mut staged = s.staged.clone();
            for f in &s.foreign {
                staged.insert(f.clone(), Some("foreign".into()));
            }
            let bad: Vec<String> = staged.iter().filter(|(p, v)| expect.get(*p) != Some(*v)).map(|(p, _)| p.clone()).collect();
            if !bad.is_empty() {
                return error(request, 409, "foreign_staged", json!({ "staged": bad }));
            }
            s.commits.push(json_body.clone());
            s.staged.clear();
            reply(request, 201, json!({ "id": "c1", "message": "m", "author": "a", "committer": "a", "creation_date": 0, "parents": [] }))
        }
        _ => error(request, 404, "not_found", json!({})),
    }
}

pub struct Mount {
    pub dir: PathBuf,
    pub run: PathBuf,
    child: Child,
    _temp: tempfile::TempDir,
}

pub fn spec(temp: &Path, api: &str, writable: bool) -> (Value, PathBuf, PathBuf) {
    let mountpoint = temp.join("mnt");
    let run = temp.join("run");
    std::fs::create_dir_all(&mountpoint).unwrap();
    let mut spec: Value = serde_json::from_str(include_str!("../fixtures/spec.json")).unwrap();
    spec["api"] = api.into();
    spec["insecure"] = true.into();
    spec["space"] = SPACE.into();
    spec["branch"] = BRANCH.into();
    spec["mountpoint"] = mountpoint.to_str().unwrap().into();
    spec["writable"] = writable.into();
    spec["credentials"]["source"] = "env".into();
    spec["credentials"]["env_var"] = KEY_VAR.into();
    spec["credentials"]["config_dir"] = temp.join("config").to_str().unwrap().into();
    spec["dirs"] = json!({ "cache": temp.join("cache"), "state": temp.join("state"), "run": run });
    spec["settings"]["poll_ms"] = 200.into();
    spec["settings"]["autocommit_delay_ms"] = 300.into();
    spec["settings"]["autocommit_retry_ms"] = 600.into();
    spec["settings"]["unsent_retry_ms"] = json!([200, 400]);
    spec["settings"]["kernel_ttl_ms"] = 1.into();
    (spec, mountpoint, run)
}

pub fn mount(api: &str, tweak: impl FnOnce(&mut Value)) -> Mount {
    let temp = tempfile::tempdir().unwrap();
    let (mut spec, dir, run) = spec(temp.path(), api, true);
    tweak(&mut spec);
    let spec_path = temp.path().join("mount.json");
    std::fs::write(&spec_path, spec.to_string()).unwrap();
    let child = Command::new(env!("CARGO_BIN_EXE_rift-fuse")).arg(&spec_path).env(KEY_VAR, "rk_stub").stdout(Stdio::null()).stderr(Stdio::inherit()).spawn().unwrap();
    let mount = Mount { dir, run, child, _temp: temp };
    mount.wait_state("ready");
    mount
}

impl Mount {
    pub fn status(&self) -> Option<Value> {
        serde_json::from_str(&std::fs::read_to_string(self.run.join("status.json")).ok()?).ok()
    }

    pub fn wait_state(&self, state: &str) {
        wait(|| self.status().is_some_and(|s| s["state"] == state), &format!("state {state}"));
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    pub fn unmount(mut self) {
        let _ = Command::new("fusermount3").arg("-u").arg(&self.dir).status();
        let _ = self.child.wait();
    }
}

impl Drop for Mount {
    fn drop(&mut self) {
        if std::env::var("RIFT_TEST_KEEP_LOG").is_ok() {
            eprintln!("{}", std::fs::read_to_string(self.run.join("mount.log")).unwrap_or_default());
        }
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = Command::new("fusermount3").arg("-uz").arg(&self.dir).status();
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

const WAIT_LIMIT: Duration = Duration::from_secs(10);

pub fn wait(mut done: impl FnMut() -> bool, what: &str) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < WAIT_LIMIT, "timed out waiting for {what}");
        thread::sleep(Duration::from_millis(25));
    }
}
