use crate::api::Api;
use crate::cache::Cache;
use crate::commit::Committer;
use crate::log::Log;
use crate::meta::Meta;
use crate::rules::Rules;
use crate::spec::Spec;
use crate::status::Status;
use crate::unsent::Unsent;
use crate::work::WorkFile;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::Duration;

// Everything the session thread, the workers and the background threads share.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fault {
    // The mount turned read-only while running, for the reason given (F1: branch deleted).
    ReadOnly(String),
    // The server refused the credential: cached reads only (F1).
    Revoked,
}

// One save at a time per path, so a save always starts from the md5 the one before it left.
#[derive(Default)]
pub struct Gate {
    busy: Mutex<HashSet<String>>,
    free: Condvar,
}

pub struct GateGuard<'a> {
    gate: &'a Gate,
    path: String,
}

impl Gate {
    pub fn enter(&self, path: &str) -> GateGuard<'_> {
        let mut busy = self.busy.lock().unwrap_or_else(|e| e.into_inner());
        while busy.contains(path) {
            busy = self.free.wait(busy).unwrap_or_else(|e| e.into_inner());
        }
        busy.insert(path.to_string());
        GateGuard { gate: self, path: path.to_string() }
    }
}

impl Drop for GateGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut busy) = self.gate.busy.lock() {
            busy.remove(&self.path);
        }
        self.gate.free.notify_all();
    }
}

#[derive(Default)]
pub struct Stop {
    flag: Mutex<bool>,
    wake: Condvar,
}

impl Stop {
    pub fn is_set(&self) -> bool {
        *self.flag.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn set(&self) {
        *self.flag.lock().unwrap_or_else(|e| e.into_inner()) = true;
        self.wake.notify_all();
    }

    // Sleeps up to `time`; true when the mount is stopping.
    pub fn sleep(&self, time: Duration) -> bool {
        let flag = self.flag.lock().unwrap_or_else(|e| e.into_inner());
        let (flag, _) = self.wake.wait_timeout_while(flag, time, |stopped| !*stopped).unwrap_or_else(|e| e.into_inner());
        *flag
    }
}

// Where a scratch file lives and, when it came from a remote file by a rename, which file that was.
#[derive(Clone)]
pub struct Local {
    pub file: PathBuf,
    pub origin: Option<(String, String)>,
}

pub struct Shared {
    pub spec: Spec,
    pub api: Api,
    pub meta: Mutex<Meta>,
    pub cache: Arc<Cache>,
    pub rules: RwLock<Rules>,
    pub status: Status,
    pub log: Log,
    pub committer: Committer,
    pub unsent: Unsent,
    pub works: Mutex<HashMap<String, Arc<WorkFile>>>,
    pub locals: Mutex<HashMap<String, Local>>,
    // A remote file renamed to a scratch name: kept here so a file made at the old path replaces it, not duplicates it.
    pub tombs: Mutex<HashMap<String, String>>,
    pub gate: Gate,
    pub head: Mutex<Option<String>>,
    pub fault: Mutex<Option<Fault>>,
    pub stop: Stop,
    // The server has no /changes-since, so it predates the commit check too: autocommit stays off.
    pub server_old: AtomicBool,
    pub scratch: PathBuf,
    pub work_dir: PathBuf,
    pub uid: u32,
    pub gid: u32,
    pub started_secs: i64,
    seq: AtomicU64,
}

impl Shared {
    #[allow(clippy::too_many_arguments)]
    pub fn new(spec: Spec, api: Api, meta: Meta, cache: Arc<Cache>, rules: Rules, status: Status, log: Log, unsent: Unsent, scratch: PathBuf, work_dir: PathBuf) -> Shared {
        Shared {
            spec,
            api,
            meta: Mutex::new(meta),
            cache,
            rules: RwLock::new(rules),
            status,
            log,
            committer: Committer::default(),
            unsent,
            works: Mutex::new(HashMap::new()),
            locals: Mutex::new(HashMap::new()),
            tombs: Mutex::new(HashMap::new()),
            gate: Gate::default(),
            head: Mutex::new(None),
            fault: Mutex::new(None),
            stop: Stop::default(),
            server_old: AtomicBool::new(false),
            scratch,
            work_dir,
            uid: unsafe { libc::getuid() },
            gid: unsafe { libc::getgid() },
            started_secs: now_secs(),
            seq: AtomicU64::new(0),
        }
    }

    pub fn next_file(&self, dir: &std::path::Path) -> PathBuf {
        dir.join(format!("{}", self.seq.fetch_add(1, Ordering::Relaxed)))
    }

    pub fn fault(&self) -> Option<Fault> {
        self.fault.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn set_fault(&self, fault: Option<Fault>) {
        let mut slot = self.fault.lock().unwrap_or_else(|e| e.into_inner());
        if *slot == fault {
            return;
        }
        let reason = match &fault {
            Some(Fault::ReadOnly(reason)) => Some(reason.clone()),
            Some(Fault::Revoked) => Some("the server refused this key".to_string()),
            None => self.spec.read_only_reason.clone(),
        };
        *slot = fault;
        drop(slot);
        self.status.update(|s| s.read_only_reason = reason);
    }

    // Err(errno) when a change must be refused: read-only mount, or a credential the server refused.
    pub fn check_writable(&self) -> Result<(), i32> {
        match self.fault() {
            Some(Fault::Revoked) => Err(libc::EACCES),
            Some(Fault::ReadOnly(_)) => Err(libc::EROFS),
            None if !self.spec.writable => Err(libc::EROFS),
            None => Ok(()),
        }
    }

    pub fn mark_server_old(&self, old: bool) {
        if self.server_old.swap(old, Ordering::SeqCst) == old {
            return;
        }
        let note = old.then(|| "this server cannot check what is staged, so rift mount does not commit. Run: rift commit BRANCH".to_string());
        self.status.update(|s| s.autocommit_note = note);
    }

    pub fn is_local(&self, path: &str, is_dir: bool) -> bool {
        self.rules.read().map(|r| r.is_local(path, is_dir)).unwrap_or(false)
    }

    pub fn noted_denied<T>(&self, result: &crate::error::Result<T>) {
        if matches!(result, Err(crate::error::Error::Denied(_))) {
            self.set_fault(Some(Fault::Revoked));
        }
    }
}

pub fn now_secs() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn the_gate_runs_one_holder_per_path_at_a_time() {
        let gate = Arc::new(Gate::default());
        let inside = Arc::new(AtomicUsize::new(0));
        let overlap = Arc::new(AtomicUsize::new(0));
        let threads: Vec<_> = (0..6)
            .map(|_| {
                let (gate, inside, overlap) = (gate.clone(), inside.clone(), overlap.clone());
                std::thread::spawn(move || {
                    let _guard = gate.enter("same");
                    if inside.fetch_add(1, Ordering::SeqCst) > 0 {
                        overlap.fetch_add(1, Ordering::SeqCst);
                    }
                    std::thread::sleep(Duration::from_millis(3));
                    inside.fetch_sub(1, Ordering::SeqCst);
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        assert_eq!(overlap.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn stop_wakes_a_sleeper() {
        let stop = Arc::new(Stop::default());
        let other = stop.clone();
        let sleeper = std::thread::spawn(move || other.sleep(Duration::from_secs(30)));
        std::thread::sleep(Duration::from_millis(10));
        stop.set();
        assert!(sleeper.join().unwrap());
    }
}
