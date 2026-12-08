use crate::api::{IfMatch, Linked};
use crate::cache::hash_reader;
use crate::commit::note_staged;
use crate::error::{Error, Result};
use crate::fetch;
use crate::log::now_ms;
use crate::merge::{merge3, Merged};
use crate::meta::FileMeta;
use crate::state::{now_secs, Shared};
use crate::status::{ConflictView, MergeView, UnsentView};
use crate::work::Base;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::Instant;

// Every write path ends here (W1): save(path, bytes, base). Upload with a precondition on the base; if the server's
// copy changed, merge text cleanly or write the bytes beside the original. Nothing is overwritten, nothing is dropped.

// A conflict copy tries -2, -3 ... this far before giving up.
const MAX_NAME_CLASH: u32 = 1000;

#[derive(Debug, PartialEq, Eq)]
pub enum Saved {
    Uploaded(String),
    Merged(String),
    Copy(String),
    Queued,
}

// The caller holds the gate for `path`. A failure that is not a refusal of the bytes leaves them in the unsent queue.
pub fn save(sh: &Shared, path: &str, source: &Path, base: &Base) -> Saved {
    let started = Instant::now();
    if sh.unsent.has(path) {
        return queue(sh, path, source, base, "behind an unsent save", started);
    }
    let result = upload(sh, path, source, base);
    sh.noted_denied(&result);
    match result {
        Ok(saved) => {
            sh.log.op("save", path, label(&saved), started);
            saved
        }
        Err(e) => queue(sh, path, source, base, &e.to_string(), started),
    }
}

fn label(saved: &Saved) -> &'static str {
    match saved {
        Saved::Uploaded(_) => "uploaded",
        Saved::Merged(_) => "merged",
        Saved::Copy(_) => "conflict-copy",
        Saved::Queued => "unsent",
    }
}

// Keeps the bytes and shows them as the file now, so a program that reads it back sees what it wrote.
fn queue(sh: &Shared, path: &str, source: &Path, base: &Base, why: &str, started: Instant) -> Saved {
    let kept = File::open(source).map_err(Error::from).and_then(|mut f| sh.unsent.put(path, base, &mut f, &sh.spec.settings));
    if let Err(e) = kept {
        sh.log.line(&format!("unsent {path} could not be kept: {e}"));
    }
    if let Ok(mut file) = File::open(source) {
        if let Ok((md5, size)) = hash_reader(&mut file) {
            record(sh, path, &md5, size, source, false);
        }
    }
    update_unsent(sh);
    sh.log.op("save", path, &format!("unsent: {why}"), started);
    Saved::Queued
}

pub fn update_unsent(sh: &Shared) {
    let list: Vec<UnsentView> = sh.unsent.list().into_iter().map(|(path, since)| UnsentView { path, since }).collect();
    sh.status.update(|s| s.unsent = list);
}

// Hashes and uploads without queueing on failure; the retry thread calls this too.
pub fn upload(sh: &Shared, path: &str, source: &Path, base: &Base) -> Result<Saved> {
    let mut file = File::open(source)?;
    let (md5, size) = hash_reader(&mut file)?;
    if push(sh, path, &mut file, &md5, size, &base.if_match())? == Linked::Done {
        record(sh, path, &md5, size, source, true);
        return Ok(Saved::Uploaded(md5));
    }
    resolve(sh, path, source, &mut file, &md5, size, base)
}

fn push(sh: &Shared, path: &str, file: &mut File, md5: &str, size: u64, if_match: &IfMatch) -> Result<Linked> {
    let target = sh.api.upload_target(path)?;
    sh.api.put_bytes(&target.url, file, size)?;
    sh.api.link(path, &target, md5, size, Some(if_match))
}

// The server's copy changed under us: edit beats delete, text merges, anything else becomes a conflict copy.
fn resolve(sh: &Shared, path: &str, source: &Path, file: &mut File, md5: &str, size: u64, base: &Base) -> Result<Saved> {
    let mut latest = sh.api.download_of(path)?;
    for _ in 0..sh.spec.settings.merge_attempts {
        let Some(theirs) = latest.take() else {
            if push(sh, path, file, md5, size, &IfMatch::Absent)? == Linked::Done {
                record(sh, path, md5, size, source, true);
                return Ok(Saved::Uploaded(md5.to_string()));
            }
            latest = sh.api.download_of(path)?;
            continue;
        };
        let theirs_md5 = theirs.checksum.clone().unwrap_or_default();
        if theirs_md5 == md5 {
            record(sh, path, md5, size, source, false);
            return Ok(Saved::Uploaded(md5.to_string()));
        }
        let Some(merged) = merged_bytes(sh, path, file, size, base, &theirs_md5, theirs.size_bytes)? else { break };
        let temp = sh.next_file(&sh.work_dir);
        fs::write(&temp, &merged)?;
        let outcome = merge_push(sh, path, &temp, &theirs_md5);
        let _ = fs::remove_file(&temp);
        match outcome? {
            Some(merged_md5) => {
                sh.status.update(|s| s.merges.push(MergeView { path: path.to_string(), at: now_ms() }));
                return Ok(Saved::Merged(merged_md5));
            }
            None => latest = sh.api.download_of(path)?,
        }
    }
    conflict_copy(sh, path, source, file, md5, size)
}

// Uploads merged bytes onto `theirs`. None when the server's copy moved again.
fn merge_push(sh: &Shared, path: &str, temp: &Path, theirs_md5: &str) -> Result<Option<String>> {
    let mut file = File::open(temp)?;
    let (md5, size) = hash_reader(&mut file)?;
    if push(sh, path, &mut file, &md5, size, &IfMatch::Md5(theirs_md5.to_string()))? == Linked::Changed {
        return Ok(None);
    }
    record(sh, path, &md5, size, temp, true);
    Ok(Some(md5))
}

fn conflict_copy(sh: &Shared, path: &str, source: &Path, file: &mut File, md5: &str, size: u64) -> Result<Saved> {
    let stamp = utc_compact(now_ms());
    for n in 1..=MAX_NAME_CLASH {
        let name = conflict_name(path, &sh.spec.settings.conflict_label, &stamp, &sh.spec.principal, n);
        if push(sh, &name, file, md5, size, &IfMatch::Absent)? == Linked::Done {
            record(sh, &name, md5, size, source, true);
            refresh_original(sh, path)?;
            sh.status.update(|s| s.conflicts.push(ConflictView { path: path.to_string(), copy: name.clone(), at: now_ms() }));
            return Ok(Saved::Copy(name));
        }
    }
    Err(Error::other(format!("no free conflict name for {path}")))
}

// The original keeps the server's version: take its checksum into the tree.
fn refresh_original(sh: &Shared, path: &str) -> Result<()> {
    let found = sh.api.download_of(path)?;
    let mut meta = sh.meta.lock().map_err(|_| Error::other("meta lock poisoned"))?;
    match found {
        Some(d) => {
            let _ = meta.put_file(path, FileMeta { size: d.size_bytes.unwrap_or(0), md5: d.checksum.unwrap_or_default(), mtime: now_secs(), local: false });
        }
        None => {
            let _ = meta.remove_file(path);
        }
    }
    Ok(())
}

// Ours merged onto theirs from the base. None when the file is binary, too big, has no cached base, or overlaps.
fn merged_bytes(sh: &Shared, path: &str, ours: &mut File, size: u64, base: &Base, theirs_md5: &str, theirs_size: Option<u64>) -> Result<Option<Vec<u8>>> {
    let settings = &sh.spec.settings;
    let limit = settings.merge_max_bytes;
    let Some(base_md5) = base.md5() else { return Ok(None) };
    if size > limit || theirs_size.map_or(true, |s| s > limit) {
        return Ok(None);
    }
    let Some((mut base_file, _pin)) = sh.cache.get(base_md5) else { return Ok(None) };
    let Some(base_bytes) = read_limited(&mut base_file, limit)? else { return Ok(None) };
    let mut theirs_open = fetch::ensure(sh, path, theirs_md5)?;
    let Some(theirs_bytes) = read_limited(&mut theirs_open.file, limit)? else { return Ok(None) };
    let Some(our_bytes) = read_limited(ours, limit)? else { return Ok(None) };
    let probe = settings.binary_probe_bytes;
    if [&base_bytes, &our_bytes, &theirs_bytes].iter().any(|b| looks_binary(b, probe)) {
        return Ok(None);
    }
    Ok(match merge3(&base_bytes, &our_bytes, &theirs_bytes) {
        Merged::Clean(bytes) => Some(bytes),
        Merged::Conflict => None,
    })
}

fn read_limited(file: &mut File, limit: u64) -> Result<Option<Vec<u8>>> {
    file.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    Ok((bytes.len() as u64 <= limit).then_some(bytes))
}

pub fn looks_binary(bytes: &[u8], probe: usize) -> bool {
    bytes[..bytes.len().min(probe)].contains(&0)
}

// The modified time of the bytes just saved. It is what the file showed while it was open, so an editor that noted
// the time after its save sees no change when the upload ends.
fn written_at(source: &Path) -> i64 {
    let modified = fs::metadata(source).and_then(|m| m.modified()).ok();
    modified.and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or_else(now_secs, |d| d.as_secs() as i64)
}

// The tree, the cache and the autocommit learn what was written.
fn record(sh: &Shared, path: &str, md5: &str, size: u64, source: &Path, staged: bool) {
    if let Ok(mut meta) = sh.meta.lock() {
        let _ = meta.put_file(path, FileMeta { size, md5: md5.to_string(), mtime: written_at(source), local: false });
    }
    let _ = sh.cache.adopt(md5, source);
    if staged {
        sh.committer.staged_put(path, md5);
        note_staged(sh);
    }
    if sh.rules.read().map(|r| r.is_rule_file(path)).unwrap_or(false) {
        crate::poll::refresh_rules(sh);
    }
}

// The retry thread: sends what is in the unsent queue, on the schedule in the settings.
pub fn run_unsent(sh: &Shared) {
    while let Some(item) = sh.unsent.next(&|| sh.stop.is_set()) {
        let started = Instant::now();
        let source = sh.unsent.bytes_path(item.id);
        let _gate = sh.gate.enter(&item.path);
        let result = upload(sh, &item.path, &source, &item.base);
        sh.noted_denied(&result);
        match result {
            Ok(saved) => {
                sh.log.op("retry", &item.path, label(&saved), started);
                sh.unsent.done(&item);
            }
            Err(e) => {
                sh.log.op("retry", &item.path, &format!("failed: {e}"), started);
                sh.unsent.failed(&item, &sh.spec.settings);
            }
        }
        update_unsent(sh);
    }
}

// `name (conflict 20261114T010203Z principal).ext`; a clash adds -2, -3 inside the parentheses.
pub fn conflict_name(path: &str, label: &str, stamp: &str, principal: &str, attempt: u32) -> String {
    let (dir, file) = match path.rsplit_once('/') {
        Some((dir, file)) => (Some(dir), file),
        None => (None, path),
    };
    let (stem, ext) = match file.rfind('.') {
        Some(at) if at > 0 => (&file[..at], &file[at..]),
        _ => (file, ""),
    };
    let who = if attempt <= 1 { principal.to_string() } else { format!("{principal}-{attempt}") };
    let name = format!("{stem} ({label} {stamp} {who}){ext}");
    match dir {
        Some(dir) => format!("{dir}/{name}"),
        None => name,
    }
}

const SECONDS_PER_DAY: u64 = 86_400;
const DAYS_TO_EPOCH_ERA: i64 = 719_468;
const DAYS_PER_ERA: i64 = 146_097;

// Compact UTC time, 20261114T010203Z.
pub fn utc_compact(unix_ms: u64) -> String {
    let secs = unix_ms / 1000;
    let (days, rest) = (secs / SECONDS_PER_DAY, secs % SECONDS_PER_DAY);
    let (hour, minute, second) = (rest / 3600, rest % 3600 / 60, rest % 60);
    let z = days as i64 + DAYS_TO_EPOCH_ERA;
    let era = z.div_euclid(DAYS_PER_ERA);
    let day_of_era = z.rem_euclid(DAYS_PER_ERA);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 { month_index + 3 } else { month_index - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!("{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_conflict_name_has_the_flashdrive_form() {
        assert_eq!(conflict_name("report.txt", "conflict", "20261114T010203Z", "a1b2c3d4", 1), "report (conflict 20261114T010203Z a1b2c3d4).txt");
    }

    #[test]
    fn a_clash_adds_a_number_inside_the_parentheses() {
        assert_eq!(conflict_name("a/b/report.txt", "conflict", "T", "bot", 2), "a/b/report (conflict T bot-2).txt");
        assert_eq!(conflict_name("a/b/report.txt", "conflict", "T", "bot", 3), "a/b/report (conflict T bot-3).txt");
    }

    #[test]
    fn names_without_an_extension_or_with_a_leading_dot_keep_their_whole_name() {
        assert_eq!(conflict_name("Makefile", "conflict", "T", "bot", 1), "Makefile (conflict T bot)");
        assert_eq!(conflict_name(".bashrc", "conflict", "T", "bot", 1), ".bashrc (conflict T bot)");
        assert_eq!(conflict_name("a.tar.gz", "conflict", "T", "bot", 1), "a.tar (conflict T bot).gz");
    }

    #[test]
    fn utc_time_is_compact_and_right() {
        assert_eq!(utc_compact(0), "19700101T000000Z");
        assert_eq!(utc_compact(1_700_000_000_000), "20231114T221320Z");
        assert_eq!(utc_compact(951_782_400_000), "20000229T000000Z");
    }

    #[test]
    fn a_nul_byte_in_the_probe_makes_a_file_binary() {
        assert!(looks_binary(b"ab\0cd", 8));
        assert!(!looks_binary(b"abcd\0", 4));
        assert!(!looks_binary(b"text", 8));
    }
}
