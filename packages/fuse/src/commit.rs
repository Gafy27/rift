use crate::api::Expected;
use crate::log::now_ms;
use crate::state::Shared;
use crate::status::{CommitResult, LastCommit};
use std::collections::BTreeMap;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

// Autocommit (W3). The mount commits only paths it wrote: the commit names them in `expect`, so the server refuses it
// (409 foreign_staged) when anything else is staged, instead of publishing someone else's files under this name.

#[derive(Default)]
struct Staged {
    // path -> checksum of our write, or None for our delete
    paths: BTreeMap<String, Option<String>>,
    last_upload: Option<Instant>,
    retry_at: Option<Instant>,
    stopping: bool,
}

#[derive(Default)]
pub struct Committer {
    inner: Mutex<Staged>,
    wake: Condvar,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Nothing,
    // Not tried: the server cannot check what is staged.
    Held,
    Committed(usize),
    Foreign(Vec<String>),
    Failed(String),
}

impl Committer {
    fn lock(&self) -> std::sync::MutexGuard<'_, Staged> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    // A new upload restarts the quiet period and lifts a wait that followed a refusal.
    fn record(&self, path: &str, value: Option<String>) {
        let mut staged = self.lock();
        staged.paths.insert(path.to_string(), value);
        staged.last_upload = Some(Instant::now());
        staged.retry_at = None;
        self.wake.notify_all();
    }

    pub fn staged_put(&self, path: &str, md5: &str) {
        self.record(path, Some(md5.to_string()));
    }

    pub fn staged_delete(&self, path: &str) {
        self.record(path, None);
    }

    pub fn count(&self) -> usize {
        self.lock().paths.len()
    }

    pub fn shutdown(&self) {
        self.lock().stopping = true;
        self.wake.notify_all();
    }

    fn snapshot(&self) -> Vec<(String, Option<String>)> {
        self.lock().paths.iter().map(|(p, v)| (p.clone(), v.clone())).collect()
    }

    // Forgets paths the server no longer shows as ours.
    fn drop_paths(&self, paths: &[String]) {
        let mut staged = self.lock();
        for path in paths {
            staged.paths.remove(path);
        }
    }

    fn settle(&self, snapshot: &[(String, Option<String>)]) {
        let mut staged = self.lock();
        for (path, value) in snapshot {
            if staged.paths.get(path) == Some(value) {
                staged.paths.remove(path);
            }
        }
    }

    fn retry_after(&self, wait: Duration) {
        self.lock().retry_at = Some(Instant::now() + wait);
    }
}

pub fn note_staged(sh: &Shared) {
    let count = sh.committer.count();
    sh.status.update(|s| s.staged = count);
}

// One commit try of everything we staged. Also used by `rift umount` for the final commit.
pub fn commit_now(sh: &Shared) -> Outcome {
    if sh.server_old.load(std::sync::atomic::Ordering::SeqCst) && sh.committer.count() > 0 {
        return Outcome::Held;
    }
    loop {
        let snapshot = sh.committer.snapshot();
        if snapshot.is_empty() {
            return Outcome::Nothing;
        }
        let expect: Vec<Expected> = snapshot.iter().map(|(path, value)| Expected { path, checksum: value.as_deref() }).collect();
        let message = sh.spec.settings.commit_message.replace("{count}", &snapshot.len().to_string());
        let started = Instant::now();
        let result = sh.api.commit(&message, &expect);
        sh.noted_denied(&result);
        let count = snapshot.len();
        match result {
            Ok(()) => {
                sh.committer.settle(&snapshot);
                sh.log.op("commit", "", &format!("ok {count}"), started);
                sh.status.update(|s| {
                    s.foreign_staged.clear();
                    s.last_commit = Some(LastCommit { at: now_ms(), result: CommitResult::Committed, count });
                });
                note_staged(sh);
                return Outcome::Committed(count);
            }
            Err(e) => {
                let Some(listed) = e.foreign_staged() else {
                    sh.log.op("commit", "", &format!("failed {e}"), started);
                    sh.status.update(|s| s.last_commit = Some(LastCommit { at: now_ms(), result: CommitResult::Failed, count }));
                    return Outcome::Failed(e.to_string());
                };
                // A listed path that is one of ours is not staged the way we wrote it (someone replaced it, or our
                // write left no change). It is not ours to commit, so drop it and try again with the rest.
                let ours: Vec<String> = listed.iter().filter(|p| snapshot.iter().any(|(s, _)| s == *p)).cloned().collect();
                if !ours.is_empty() {
                    sh.committer.drop_paths(&ours);
                    note_staged(sh);
                    continue;
                }
                let foreign = listed.to_vec();
                sh.log.op("commit", "", &format!("foreign_staged {}", foreign.len()), started);
                sh.status.update(|s| {
                    s.foreign_staged = foreign.clone();
                    s.last_commit = Some(LastCommit { at: now_ms(), result: CommitResult::ForeignStaged, count });
                });
                return Outcome::Foreign(foreign);
            }
        }
    }
}

// The commit thread: ten quiet seconds after the last upload, then a try; a refusal waits for the next upload or the
// retry time.
pub fn run(sh: &Shared) {
    let delay = Duration::from_millis(sh.spec.settings.autocommit_delay_ms);
    let retry = Duration::from_millis(sh.spec.settings.autocommit_retry_ms);
    loop {
        {
            let mut staged = sh.committer.lock();
            loop {
                if staged.stopping {
                    return;
                }
                if staged.paths.is_empty() {
                    staged = sh.committer.wake.wait(staged).unwrap_or_else(|e| e.into_inner());
                    continue;
                }
                let now = Instant::now();
                let quiet = staged.last_upload.map_or(now, |t| t + delay);
                let due = staged.retry_at.map_or(quiet, |r| r.max(quiet));
                if due <= now {
                    break;
                }
                staged = sh.committer.wake.wait_timeout(staged, due - now).map(|(g, _)| g).unwrap_or_else(|e| e.into_inner().0);
            }
        }
        match commit_now(sh) {
            Outcome::Foreign(_) | Outcome::Failed(_) | Outcome::Held => sh.committer.retry_after(retry),
            Outcome::Nothing | Outcome::Committed(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settle_keeps_a_path_that_changed_during_the_commit() {
        let committer = Committer::default();
        committer.staged_put("a", "1");
        committer.staged_put("b", "1");
        let snapshot = committer.snapshot();
        committer.staged_put("a", "2");
        committer.settle(&snapshot);
        assert_eq!(committer.snapshot(), vec![("a".to_string(), Some("2".to_string()))]);
    }

    #[test]
    fn a_new_upload_lifts_the_retry_wait() {
        let committer = Committer::default();
        committer.staged_put("a", "1");
        committer.retry_after(Duration::from_secs(60));
        assert!(committer.lock().retry_at.is_some());
        committer.staged_put("b", "1");
        assert!(committer.lock().retry_at.is_none());
    }

    #[test]
    fn a_delete_is_staged_as_none() {
        let committer = Committer::default();
        committer.staged_delete("gone");
        assert_eq!(committer.snapshot(), vec![("gone".to_string(), None)]);
    }
}
