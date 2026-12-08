use crate::log::now_ms;
use crate::spec::Spec;
use serde::Serialize;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

// What `rift mount` lists. The file is replaced whole on every change, so a reader never sees half of it.

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Starting,
    Ready,
    Stopping,
    Stopped,
}

#[derive(Debug, Clone, Serialize)]
pub struct UnsentView {
    pub path: String,
    pub since: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConflictView {
    pub path: String,
    pub copy: String,
    pub at: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct MergeView {
    pub path: String,
    pub at: u64,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CommitResult {
    Committed,
    ForeignStaged,
    Failed,
}

#[derive(Debug, Clone, Serialize)]
pub struct LastCommit {
    pub at: u64,
    pub result: CommitResult,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct StatusData {
    pub version: u32,
    pub pid: u32,
    pub state: State,
    pub mountpoint: String,
    pub space: String,
    pub branch: String,
    pub writable: bool,
    pub read_only_reason: Option<String>,
    pub head: Option<String>,
    pub staged: usize,
    pub foreign_staged: Vec<String>,
    pub unsent: Vec<UnsentView>,
    pub conflicts: Vec<ConflictView>,
    pub merges: Vec<MergeView>,
    pub last_commit: Option<LastCommit>,
    pub autocommit_note: Option<String>,
    pub updated_at: u64,
}

const STATUS_VERSION: u32 = 1;

pub struct Status {
    path: PathBuf,
    max: usize,
    data: Mutex<StatusData>,
}

fn cap<T>(list: &mut Vec<T>, max: usize) {
    if list.len() > max {
        list.drain(..list.len() - max);
    }
}

impl Status {
    pub fn new(spec: &Spec, path: PathBuf) -> Status {
        let data = StatusData {
            version: STATUS_VERSION,
            pid: std::process::id(),
            state: State::Starting,
            mountpoint: spec.mountpoint.to_string_lossy().to_string(),
            space: spec.space.clone(),
            branch: spec.branch.clone(),
            writable: spec.writable,
            read_only_reason: spec.read_only_reason.clone(),
            head: None,
            staged: 0,
            foreign_staged: Vec::new(),
            unsent: Vec::new(),
            conflicts: Vec::new(),
            merges: Vec::new(),
            last_commit: None,
            autocommit_note: None,
            updated_at: now_ms(),
        };
        Status { path, max: spec.settings.status_list_max, data: Mutex::new(data) }
    }

    pub fn update(&self, change: impl FnOnce(&mut StatusData)) {
        let Ok(mut data) = self.data.lock() else { return };
        change(&mut data);
        cap(&mut data.unsent, self.max);
        cap(&mut data.conflicts, self.max);
        cap(&mut data.merges, self.max);
        data.foreign_staged.truncate(self.max);
        data.updated_at = now_ms();
        let temp = self.path.with_extension("tmp");
        if let Ok(text) = serde_json::to_string_pretty(&*data) {
            if fs::write(&temp, text + "\n").is_ok() {
                let _ = fs::rename(&temp, &self.path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_status_file_has_the_shape_the_cli_reads() {
        let want: serde_json::Value = serde_json::from_str(include_str!("../tests/fixtures/status.json")).unwrap();
        let data = StatusData {
            version: 1,
            pid: 4242,
            state: State::Ready,
            mountpoint: "/home/user/work".into(),
            space: "team".into(),
            branch: "agent/bot/work".into(),
            writable: false,
            read_only_reason: Some("role read cannot write".into()),
            head: Some("a".repeat(40)),
            staged: 2,
            foreign_staged: vec!["other.txt".into()],
            unsent: vec![UnsentView { path: "a.txt".into(), since: 1 }],
            conflicts: vec![ConflictView { path: "b.txt".into(), copy: "b (conflict 20261125T010203Z bot).txt".into(), at: 2 }],
            merges: vec![MergeView { path: "c.txt".into(), at: 3 }],
            last_commit: Some(LastCommit { at: 4, result: CommitResult::ForeignStaged, count: 2 }),
            autocommit_note: Some("server too old".into()),
            updated_at: 5,
        };
        assert_eq!(serde_json::to_value(&data).unwrap(), want);
    }

    #[test]
    fn long_lists_keep_the_newest() {
        let mut list: Vec<u32> = (0..10).collect();
        cap(&mut list, 3);
        assert_eq!(list, vec![7, 8, 9]);
    }
}
