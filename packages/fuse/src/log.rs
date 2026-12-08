use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

// One line per operation: time, op, path, status, ms. Never a key, a token, a URL or file contents.
pub struct Log {
    file: Mutex<File>,
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl Log {
    pub fn open(path: &Path) -> std::io::Result<Log> {
        let file = OpenOptions::new().create(true).append(true).open(path)?;
        Ok(Log { file: Mutex::new(file) })
    }

    pub fn op(&self, op: &str, path: &str, status: &str, started: Instant) {
        self.line(&format!("{op} {path} {status} {}ms", started.elapsed().as_millis()));
    }

    pub fn line(&self, text: &str) {
        let Ok(mut file) = self.file.lock() else { return };
        let _ = writeln!(file, "{} {text}", now_ms());
    }
}
