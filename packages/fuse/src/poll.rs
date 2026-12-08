use crate::api::{ChangeEntry, TreeEntry};
use crate::error::{Error, Result};
use crate::fetch;
use crate::meta::FileMeta;
use crate::rules::Rules;
use crate::state::{now_secs, Fault, Shared};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::time::Duration;

// Metadata in memory (R1): one recursive /tree at mount, then /changes-since every few seconds. A path is updated only
// when the server's md5 differs from ours, so our own uploads never look like changes.

const OP_DELETE: &str = "delete";

// Paths whose state this mount owns for now: open for write, or saved locally and waiting to be sent.
fn busy_paths(sh: &Shared) -> HashSet<String> {
    let mut busy: HashSet<String> = sh.works.lock().map(|w| w.keys().cloned().collect()).unwrap_or_default();
    busy.extend(sh.unsent.list().into_iter().map(|(path, _)| path));
    busy.extend(sh.tombs.lock().map(|t| t.keys().cloned().collect::<Vec<_>>()).unwrap_or_default());
    busy
}

fn set_head(sh: &Shared, head: &str) {
    if let Ok(mut slot) = sh.head.lock() {
        *slot = Some(head.to_string());
    }
    sh.status.update(|s| s.head = Some(head.to_string()));
}

// The first read of the branch. The head comes first: a change between the two reads shows up in the first poll.
pub fn load_initial(sh: &Shared) -> Result<()> {
    let head = sh.api.branch_head()?.ok_or_else(|| Error::other(format!("branch {} does not exist", sh.spec.branch)))?;
    relist_with(sh, sh.api.tree()?);
    set_head(sh, &head);
    refresh_rules(sh);
    if matches!(sh.api.changes_since(&head, None), Err(e) if e.is_not_found()) {
        sh.mark_server_old(true);
    }
    Ok(())
}

// The branch moved too far for a diff: read it all again and bring the tree in line.
fn relist(sh: &Shared) -> Result<()> {
    let head = sh.api.branch_head()?.ok_or_else(|| Error::other("branch deleted"))?;
    relist_with(sh, sh.api.tree()?);
    set_head(sh, &head);
    refresh_rules(sh);
    Ok(())
}

fn relist_with(sh: &Shared, entries: Vec<TreeEntry>) {
    let busy = busy_paths(sh);
    let remote: HashSet<&str> = entries.iter().map(|e| e.path.as_str()).collect();
    let Ok(mut meta) = sh.meta.lock() else { return };
    for (path, _) in meta.all_remote() {
        if !remote.contains(path.as_str()) && !busy.contains(&path) {
            let _ = meta.remove_file(&path);
        }
    }
    for entry in &entries {
        let md5 = entry.checksum.clone().unwrap_or_default();
        if busy.contains(&entry.path) || meta.file(&entry.path).is_some_and(|f| f.md5 == md5 && !f.local) {
            continue;
        }
        let file = FileMeta { size: entry.size_bytes.unwrap_or(0), md5, mtime: entry.mtime.unwrap_or_else(now_secs), local: false };
        let _ = meta.put_file(&entry.path, file);
    }
}

fn apply(sh: &Shared, entries: &[ChangeEntry]) {
    let busy = busy_paths(sh);
    let Ok(mut meta) = sh.meta.lock() else { return };
    for entry in entries {
        if busy.contains(&entry.path) || meta.file(&entry.path).is_some_and(|f| f.local) {
            continue;
        }
        if entry.op == OP_DELETE {
            let _ = meta.remove_file(&entry.path);
            continue;
        }
        let md5 = entry.checksum.clone().unwrap_or_default();
        if meta.file(&entry.path).is_some_and(|f| f.md5 == md5) {
            continue;
        }
        let mtime = entry.mtime.map_or_else(now_secs, |m| m as i64);
        let _ = meta.put_file(&entry.path, FileMeta { size: entry.size_bytes.unwrap_or(0), md5, mtime, local: false });
    }
}

fn poll_once(sh: &Shared) -> Result<()> {
    let since = sh.head.lock().ok().and_then(|h| h.clone()).ok_or_else(|| Error::other("no head to poll from"))?;
    let mut entries = Vec::new();
    let mut cursor: Option<String> = None;
    let head = loop {
        let page = sh.api.changes_since(&since, cursor.as_deref())?;
        entries.extend(page.results);
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break page.head,
        }
    };
    apply(sh, &entries);
    if entries.iter().any(|e| sh.rules.read().map(|r| r.is_rule_file(&e.path)).unwrap_or(false)) {
        refresh_rules(sh);
    }
    set_head(sh, &head);
    Ok(())
}

// The poll thread. A network failure backs the interval off; a refusal or a deleted branch changes what the mount allows.
pub fn run(sh: &Shared) {
    let settings = &sh.spec.settings;
    let normal = settings.poll();
    let longest = Duration::from_millis(settings.poll_backoff_max_ms);
    let mut wait = normal;
    let mut warned = false;
    loop {
        if sh.stop.sleep(wait) {
            return;
        }
        let result = poll_once(sh).or_else(|e| match e {
            Error::Resync => relist(sh),
            other => Err(other),
        });
        sh.noted_denied(&result);
        match result {
            Ok(()) => {
                sh.mark_server_old(false);
                wait = normal;
                if sh.fault() == Some(Fault::Revoked) {
                    sh.set_fault(None);
                }
            }
            // A 404 is a deleted branch only when the branch itself is gone; else the server lacks /changes-since.
            Err(e) if e.is_not_found() => match sh.api.branch_head() {
                Ok(None) => sh.set_fault(Some(Fault::ReadOnly("the branch was deleted".into()))),
                Ok(Some(head)) => {
                    sh.mark_server_old(true);
                    if !warned {
                        sh.log.line("changes-since answered 404 but the branch exists: this server may not have it; relisting when the head moves");
                        warned = true;
                    }
                    if matches!(sh.fault(), Some(Fault::ReadOnly(_))) {
                        sh.set_fault(None);
                    }
                    let moved = sh.head.lock().ok().and_then(|h| h.clone()).as_deref() != Some(head.as_str());
                    if moved {
                        let _ = relist(sh);
                    }
                }
                Err(_) => {}
            },
            Err(Error::Denied(_)) => {}
            Err(e) => {
                sh.log.line(&format!("poll failed: {e}"));
                if e.is_transient() {
                    wait = (wait * 2).min(longest);
                }
            }
        }
    }
}

// Reads the branch's rule files into the rules, one matcher per folder; the first rule file in a folder wins.
pub fn refresh_rules(sh: &Shared) {
    let names = &sh.spec.rule_files;
    let found: Vec<(String, String, String)> = {
        let Ok(meta) = sh.meta.lock() else { return };
        let mut by_dir: HashMap<String, (usize, String, String)> = HashMap::new();
        for (path, file) in meta.all_remote() {
            let (dir, name) = path.rsplit_once('/').unwrap_or(("", path.as_str()));
            let Some(rank) = names.iter().position(|n| n == name) else { continue };
            if by_dir.get(dir).map_or(true, |(best, _, _)| rank < *best) {
                by_dir.insert(dir.to_string(), (rank, path.clone(), file.md5));
            }
        }
        by_dir.into_iter().map(|(dir, (_, path, md5))| (dir, path, md5)).collect()
    };
    let mut rules = Rules::new(&sh.spec.settings.junk_patterns, names);
    for (dir, path, md5) in found {
        let limit = sh.spec.settings.merge_max_bytes;
        let text = fetch::ensure(sh, &path, &md5).ok().and_then(|mut opened| {
            let mut text = String::new();
            opened.file.by_ref().take(limit).read_to_string(&mut text).ok().map(|_| text)
        });
        if let Some(text) = text {
            rules.set_dir(&dir, Some(&text));
        }
    }
    if let Ok(mut slot) = sh.rules.write() {
        *slot = rules;
    }
}
