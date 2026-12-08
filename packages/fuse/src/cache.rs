use crate::error::{Error, Result};
use md5::{Digest, Md5};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

// The whole-file cache (R2): one folder per user, a file per md5, least recently used out first. A file is pinned
// while a handle uses it, so eviction never takes bytes from under an open file.

const PART_PREFIX: &str = ".part-";
const COPY_BUFFER: usize = 256 * 1024;
const PERCENT: u64 = 100;

struct Entry {
    size: u64,
    used: u64,
    pins: u32,
}

#[derive(Default)]
struct Inner {
    entries: HashMap<String, Entry>,
    total: u64,
    tick: u64,
}

pub struct Cache {
    dir: PathBuf,
    cap: u64,
    low_water: u64,
    inner: Mutex<Inner>,
    parts: AtomicU64,
}

// Keeps one cached file from being evicted until dropped.
pub struct Pin {
    cache: Arc<Cache>,
    md5: String,
}

impl Drop for Pin {
    fn drop(&mut self) {
        if let Ok(mut inner) = self.cache.inner.lock() {
            if let Some(entry) = inner.entries.get_mut(&self.md5) {
                entry.pins = entry.pins.saturating_sub(1);
            }
        }
    }
}

pub enum Fetched {
    Cached(File, Pin),
    // The bytes hash to something other than the expected md5. They are served once and not kept.
    Mismatch(File, String),
}

pub fn hash_reader(reader: &mut impl Read) -> Result<(String, u64)> {
    let mut hasher = Md5::new();
    let mut buffer = vec![0u8; COPY_BUFFER];
    let mut size = 0u64;
    loop {
        let n = reader.read(&mut buffer)?;
        if n == 0 {
            return Ok((hex::encode(hasher.finalize()), size));
        }
        hasher.update(&buffer[..n]);
        size += n as u64;
    }
}

impl Cache {
    pub fn open(dir: &Path, cap: u64, low_water_percent: u64) -> Result<Arc<Cache>> {
        fs::create_dir_all(dir)?;
        let mut found: Vec<(SystemTime, String, u64)> = Vec::new();
        for item in fs::read_dir(dir)? {
            let item = item?;
            let name = item.file_name().to_string_lossy().to_string();
            if name.starts_with(PART_PREFIX) {
                let _ = fs::remove_file(item.path());
                continue;
            }
            let meta = item.metadata()?;
            if meta.is_file() {
                found.push((meta.modified().unwrap_or(SystemTime::UNIX_EPOCH), name, meta.len()));
            }
        }
        found.sort();
        let mut inner = Inner::default();
        for (_, name, size) in found {
            inner.tick += 1;
            inner.total += size;
            inner.entries.insert(name, Entry { size, used: inner.tick, pins: 0 });
        }
        let cache = Arc::new(Cache { dir: dir.to_path_buf(), cap, low_water: cap / PERCENT * low_water_percent, inner: Mutex::new(inner), parts: AtomicU64::new(0) });
        cache.evict()?;
        Ok(cache)
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Inner>> {
        self.inner.lock().map_err(|_| Error::other("cache lock poisoned"))
    }

    pub fn path_of(&self, md5: &str) -> PathBuf {
        self.dir.join(md5)
    }

    #[cfg(test)]
    pub fn total(&self) -> u64 {
        self.lock().map(|i| i.total).unwrap_or(0)
    }

    // The cached file and a pin on it, or None when it is not there.
    pub fn get(self: &Arc<Self>, md5: &str) -> Option<(File, Pin)> {
        let mut inner = self.lock().ok()?;
        inner.tick += 1;
        let tick = inner.tick;
        let entry = inner.entries.get_mut(md5)?;
        match File::open(self.dir.join(md5)) {
            Ok(file) => {
                entry.used = tick;
                entry.pins += 1;
                Some((file, Pin { cache: self.clone(), md5: md5.to_string() }))
            }
            Err(_) => {
                let size = entry.size;
                inner.entries.remove(md5);
                inner.total = inner.total.saturating_sub(size);
                None
            }
        }
    }

    // Streams `reader` into the cache under `expected`, hashing as the bytes land.
    pub fn insert(self: &Arc<Self>, expected: &str, reader: &mut impl Read) -> Result<Fetched> {
        let part = self.dir.join(format!("{PART_PREFIX}{}-{}", std::process::id(), self.parts.fetch_add(1, Ordering::Relaxed)));
        let (actual, size) = write_hashed(&part, reader)?;
        if actual != expected {
            let file = File::open(&part)?;
            let _ = fs::remove_file(&part);
            return Ok(Fetched::Mismatch(file, actual));
        }
        fs::rename(&part, self.dir.join(expected))?;
        // Registered pinned, so the eviction this insert triggers cannot take the file being returned.
        self.register(expected, size, 1)?;
        let pin = Pin { cache: self.clone(), md5: expected.to_string() };
        self.evict()?;
        Ok(Fetched::Cached(File::open(self.dir.join(expected))?, pin))
    }

    // Takes a file we just uploaded into the cache without downloading it back.
    pub fn adopt(self: &Arc<Self>, md5: &str, from: &Path) -> Result<()> {
        if self.lock()?.entries.contains_key(md5) {
            return Ok(());
        }
        let part = self.dir.join(format!("{PART_PREFIX}{}-{}", std::process::id(), self.parts.fetch_add(1, Ordering::Relaxed)));
        let size = fs::copy(from, &part)?;
        fs::rename(&part, self.dir.join(md5))?;
        self.register(md5, size, 0)?;
        self.evict()
    }

    fn register(&self, md5: &str, size: u64, pins: u32) -> Result<()> {
        let mut inner = self.lock()?;
        inner.tick += 1;
        let tick = inner.tick;
        let carried = inner.entries.get(md5).map_or(0, |old| old.pins);
        if let Some(old) = inner.entries.insert(md5.to_string(), Entry { size, used: tick, pins: pins + carried }) {
            inner.total = inner.total.saturating_sub(old.size);
        }
        inner.total += size;
        Ok(())
    }

    // Above the cap, drops the least recently used unpinned files down to the low-water mark.
    fn evict(&self) -> Result<()> {
        let mut inner = self.lock()?;
        if inner.total <= self.cap {
            return Ok(());
        }
        let mut order: Vec<(u64, String)> = inner.entries.iter().filter(|(_, e)| e.pins == 0).map(|(k, e)| (e.used, k.clone())).collect();
        order.sort();
        for (_, md5) in order {
            if inner.total <= self.low_water {
                break;
            }
            if let Some(entry) = inner.entries.remove(&md5) {
                inner.total = inner.total.saturating_sub(entry.size);
                let _ = fs::remove_file(self.dir.join(&md5));
            }
        }
        Ok(())
    }
}

fn write_hashed(path: &Path, reader: &mut impl Read) -> Result<(String, u64)> {
    let mut file = File::create(path)?;
    let mut hasher = Md5::new();
    let mut buffer = vec![0u8; COPY_BUFFER];
    let mut size = 0u64;
    loop {
        let n = match reader.read(&mut buffer) {
            Ok(n) => n,
            Err(e) => {
                let _ = fs::remove_file(path);
                return Err(Error::Net(e.to_string()));
            }
        };
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
        if let Err(e) = file.write_all(&buffer[..n]) {
            let _ = fs::remove_file(path);
            return Err(e.into());
        }
        size += n as u64;
    }
    Ok((hex::encode(hasher.finalize()), size))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn md5_of(bytes: &[u8]) -> String {
        hex::encode(Md5::digest(bytes))
    }

    fn put(cache: &Arc<Cache>, bytes: &[u8]) -> String {
        let md5 = md5_of(bytes);
        match cache.insert(&md5, &mut &bytes[..]).unwrap() {
            Fetched::Cached(..) => md5,
            Fetched::Mismatch(..) => panic!("mismatch"),
        }
    }

    #[test]
    fn a_hit_returns_the_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let cache = Cache::open(dir.path(), 1 << 20, 90).unwrap();
        let md5 = put(&cache, b"hello");
        let (mut file, _pin) = cache.get(&md5).unwrap();
        let mut text = String::new();
        file.read_to_string(&mut text).unwrap();
        assert_eq!(text, "hello");
    }

    #[test]
    fn a_wrong_checksum_is_served_and_not_kept() {
        let dir = tempfile::tempdir().unwrap();
        let cache = Cache::open(dir.path(), 1 << 20, 90).unwrap();
        let Fetched::Mismatch(mut file, actual) = cache.insert("0".repeat(32).as_str(), &mut &b"abc"[..]).unwrap() else { panic!("expected mismatch") };
        let mut text = String::new();
        file.read_to_string(&mut text).unwrap();
        assert_eq!((text.as_str(), actual), ("abc", md5_of(b"abc")));
        assert_eq!(cache.total(), 0);
    }

    #[test]
    fn eviction_stops_at_the_low_water_mark_and_skips_pinned_files() {
        let dir = tempfile::tempdir().unwrap();
        let cache = Cache::open(dir.path(), 100, 50).unwrap();
        let first = put(&cache, &[1u8; 40]);
        let pin = cache.get(&first).unwrap();
        put(&cache, &[2u8; 40]);
        put(&cache, &[3u8; 40]);
        assert!(cache.total() <= 100);
        assert!(cache.get(&first).is_some(), "a pinned file survives");
        drop(pin);
    }

    #[test]
    fn reading_300_bytes_through_a_100_byte_cache_leaves_at_most_100() {
        let dir = tempfile::tempdir().unwrap();
        let cache = Cache::open(dir.path(), 100, 90).unwrap();
        for n in 0..10u8 {
            put(&cache, &[n; 30]);
        }
        assert!(cache.total() <= 100);
    }

    #[test]
    fn a_reopened_cache_counts_what_is_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let md5 = put(&Cache::open(dir.path(), 1 << 20, 90).unwrap(), b"kept");
        let again = Cache::open(dir.path(), 1 << 20, 90).unwrap();
        assert_eq!(again.total(), 4);
        assert!(again.get(&md5).is_some());
    }
}
