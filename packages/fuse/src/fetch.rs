use crate::cache::{Fetched, Pin};
use crate::error::{Error, Result};
use crate::meta::FileMeta;
use crate::state::{now_secs, Shared};
use std::fs::File;

// Gets a file's bytes into the cache (R2): a hit, else a presigned GET hashed as it lands.

pub struct Opened {
    pub file: File,
    // None when the bytes did not match their checksum and were served once, not kept.
    pub pin: Option<Pin>,
    pub md5: String,
}

pub fn ensure(sh: &Shared, path: &str, md5: &str) -> Result<Opened> {
    if let Some((file, pin)) = sh.cache.get(md5) {
        return Ok(Opened { file, pin: Some(pin), md5: md5.to_string() });
    }
    let attempts = sh.spec.settings.download_attempts;
    for attempt in 1..=attempts {
        let found = sh.api.download_of(path)?.ok_or_else(|| Error::Api { status: 404, code: "not_found".into(), message: format!("{path} is gone"), staged: vec![] })?;
        let (Some(url), Some(expected)) = (found.url, found.checksum) else { return Err(Error::other("download-urls gave no url")) };
        if expected != md5 {
            note_newer(sh, path, &expected, found.size_bytes);
        }
        if let Some((file, pin)) = sh.cache.get(&expected) {
            return Ok(Opened { file, pin: Some(pin), md5: expected });
        }
        let mut reader = sh.api.open_download(&url)?;
        match sh.cache.insert(&expected, &mut reader)? {
            Fetched::Cached(file, pin) => return Ok(Opened { file, pin: Some(pin), md5: expected }),
            Fetched::Mismatch(file, actual) => {
                sh.log.line(&format!("checksum {path} server={expected} bytes={actual} attempt={attempt}"));
                if attempt == attempts {
                    return Ok(Opened { file, pin: None, md5: expected });
                }
            }
        }
    }
    Err(Error::other("no download attempts configured"))
}

// The server's copy is newer than our tree says: take its checksum so the next poll finds nothing to do.
fn note_newer(sh: &Shared, path: &str, md5: &str, size: Option<u64>) {
    if sh.works.lock().map(|w| w.contains_key(path)).unwrap_or(true) || sh.unsent.has(path) {
        return;
    }
    if let Ok(mut meta) = sh.meta.lock() {
        let _ = meta.put_file(path, FileMeta { size: size.unwrap_or(0), md5: md5.to_string(), mtime: now_secs(), local: false });
    }
}
