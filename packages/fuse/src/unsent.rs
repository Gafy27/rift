use crate::error::Result;
use crate::log::now_ms;
use crate::spec::Settings;
use crate::work::Base;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex};
use std::time::Instant;

// Saves that could not reach the server (F1). The bytes and their base stay on disk and are retried; the next mount of
// the branch sends what is left. A newer save of the same path replaces the bytes and keeps the first base.

const META_EXT: &str = "json";
const BYTES_EXT: &str = "bytes";

#[derive(Serialize, Deserialize)]
struct OnDisk {
    path: String,
    base: Option<String>,
    since: u64,
}

#[derive(Debug, Clone)]
pub struct Item {
    pub id: u64,
    pub rev: u64,
    pub path: String,
    pub base: Base,
    pub since: u64,
}

struct Slot {
    item: Item,
    attempts: usize,
    due: Instant,
    running: bool,
}

#[derive(Default)]
struct Inner {
    slots: Vec<Slot>,
    next_id: u64,
}

pub struct Unsent {
    dir: PathBuf,
    inner: Mutex<Inner>,
    wake: Condvar,
}

impl Unsent {
    pub fn load(dir: &Path) -> Result<Unsent> {
        fs::create_dir_all(dir)?;
        let mut inner = Inner::default();
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if path.extension().and_then(|e| e.to_str()) != Some(META_EXT) {
                continue;
            }
            let id: u64 = match path.file_stem().and_then(|s| s.to_str()).and_then(|s| s.parse().ok()) {
                Some(id) => id,
                None => continue,
            };
            let Ok(disk) = serde_json::from_str::<OnDisk>(&fs::read_to_string(&path)?) else { continue };
            if !path.with_extension(BYTES_EXT).exists() {
                continue;
            }
            let base = disk.base.map_or(Base::Absent, Base::Md5);
            inner.next_id = inner.next_id.max(id + 1);
            inner.slots.push(Slot { item: Item { id, rev: 0, path: disk.path, base, since: disk.since }, attempts: 0, due: Instant::now(), running: false });
        }
        Ok(Unsent { dir: dir.to_path_buf(), inner: Mutex::new(inner), wake: Condvar::new() })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn bytes_path(&self, id: u64) -> PathBuf {
        self.dir.join(format!("{id}.{BYTES_EXT}"))
    }

    pub fn has(&self, path: &str) -> bool {
        self.lock().slots.iter().any(|s| s.item.path == path)
    }

    pub fn list(&self) -> Vec<(String, u64)> {
        self.lock().slots.iter().map(|s| (s.item.path.clone(), s.item.since)).collect()
    }

    // Keeps the bytes of a save that failed. A path already waiting keeps its first base and gets these bytes.
    pub fn put(&self, path: &str, base: &Base, bytes: &mut File, settings: &Settings) -> Result<()> {
        bytes.seek(SeekFrom::Start(0))?;
        let mut data = Vec::new();
        bytes.read_to_end(&mut data)?;
        let mut inner = self.lock();
        let first_wait = settings.unsent_wait(0);
        if let Some(slot) = inner.slots.iter_mut().find(|s| s.item.path == path) {
            fs::write(self.bytes_path(slot.item.id), &data)?;
            slot.item.rev += 1;
            slot.due = Instant::now() + first_wait;
            self.wake.notify_all();
            return Ok(());
        }
        let id = inner.next_id;
        inner.next_id += 1;
        fs::write(self.bytes_path(id), &data)?;
        let since = now_ms();
        let disk = OnDisk { path: path.to_string(), base: base.md5().map(str::to_string), since };
        fs::write(self.dir.join(format!("{id}.{META_EXT}")), serde_json::to_string(&disk).unwrap_or_default())?;
        inner.slots.push(Slot { item: Item { id, rev: 0, path: path.to_string(), base: base.clone(), since }, attempts: 0, due: Instant::now() + first_wait, running: false });
        self.wake.notify_all();
        Ok(())
    }

    // Waits for the next save that is due and marks it running. None when `stop` says to leave.
    pub fn next(&self, stopped: &dyn Fn() -> bool) -> Option<Item> {
        let mut inner = self.lock();
        loop {
            if stopped() {
                return None;
            }
            let now = Instant::now();
            if let Some(slot) = inner.slots.iter_mut().find(|s| !s.running && s.due <= now) {
                slot.running = true;
                return Some(slot.item.clone());
            }
            let soonest = inner.slots.iter().filter(|s| !s.running).map(|s| s.due).min();
            inner = match soonest {
                Some(due) => self.wake.wait_timeout(inner, due.saturating_duration_since(now)).map(|(guard, _)| guard).unwrap_or_else(|e| e.into_inner().0),
                None => self.wake.wait(inner).unwrap_or_else(|e| e.into_inner()),
            };
        }
    }

    // A file deleted before it was sent has nothing left to send.
    pub fn cancel(&self, path: &str) {
        let mut inner = self.lock();
        let Some(at) = inner.slots.iter().position(|s| s.item.path == path && !s.running) else { return };
        let slot = inner.slots.remove(at);
        let _ = fs::remove_file(self.bytes_path(slot.item.id));
        let _ = fs::remove_file(self.dir.join(format!("{}.{META_EXT}", slot.item.id)));
    }

    pub fn wake(&self) {
        self.wake.notify_all();
    }

    // The save went through. If newer bytes arrived meanwhile they stay and go next.
    pub fn done(&self, item: &Item) {
        let mut inner = self.lock();
        let Some(at) = inner.slots.iter().position(|s| s.item.id == item.id) else { return };
        if inner.slots[at].item.rev != item.rev {
            inner.slots[at].running = false;
            inner.slots[at].due = Instant::now();
            return;
        }
        inner.slots.remove(at);
        let _ = fs::remove_file(self.bytes_path(item.id));
        let _ = fs::remove_file(self.dir.join(format!("{}.{META_EXT}", item.id)));
    }

    pub fn failed(&self, item: &Item, settings: &Settings) {
        let mut inner = self.lock();
        if let Some(slot) = inner.slots.iter_mut().find(|s| s.item.id == item.id) {
            slot.attempts += 1;
            slot.running = false;
            slot.due = Instant::now() + settings.unsent_wait(slot.attempts);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn settings() -> Settings {
        let text = include_str!("../tests/fixtures/spec.json");
        crate::spec::Spec::parse(text).unwrap().settings
    }

    fn file_with(bytes: &[u8]) -> File {
        let mut f = tempfile::tempfile().unwrap();
        f.write_all(bytes).unwrap();
        f
    }

    #[test]
    fn a_second_save_of_a_path_keeps_the_first_base_and_the_new_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let queue = Unsent::load(dir.path()).unwrap();
        queue.put("a.txt", &Base::Md5("first".into()), &mut file_with(b"one"), &settings()).unwrap();
        queue.put("a.txt", &Base::Md5("second".into()), &mut file_with(b"two"), &settings()).unwrap();
        let item = queue.lock().slots[0].item.clone();
        assert_eq!(item.base, Base::Md5("first".into()));
        assert_eq!(fs::read(queue.bytes_path(item.id)).unwrap(), b"two");
        assert_eq!(queue.list().len(), 1);
    }

    #[test]
    fn a_reloaded_queue_finds_what_was_left() {
        let dir = tempfile::tempdir().unwrap();
        Unsent::load(dir.path()).unwrap().put("new.txt", &Base::Absent, &mut file_with(b"x"), &settings()).unwrap();
        let again = Unsent::load(dir.path()).unwrap();
        assert_eq!(again.list()[0].0, "new.txt");
        assert!(again.has("new.txt"));
    }

    #[test]
    fn done_keeps_bytes_that_arrived_during_the_send() {
        let dir = tempfile::tempdir().unwrap();
        let queue = Unsent::load(dir.path()).unwrap();
        queue.put("a", &Base::Absent, &mut file_with(b"1"), &settings()).unwrap();
        let sending = queue.lock().slots[0].item.clone();
        queue.put("a", &Base::Absent, &mut file_with(b"2"), &settings()).unwrap();
        queue.done(&sending);
        assert!(queue.has("a"));
    }
}
