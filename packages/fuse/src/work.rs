use crate::api::IfMatch;
use crate::cache::Pin;
use std::fs::File;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::sync::Mutex;

// A file open for writing: a temp copy, the md5 it started from, and who has it open (W1).

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Base {
    Absent,
    Md5(String),
}

impl Base {
    pub fn if_match(&self) -> IfMatch {
        match self {
            Base::Absent => IfMatch::Absent,
            Base::Md5(md5) => IfMatch::Md5(md5.clone()),
        }
    }

    pub fn md5(&self) -> Option<&str> {
        match self {
            Base::Absent => None,
            Base::Md5(md5) => Some(md5),
        }
    }
}

pub struct WorkFile {
    pub path: Mutex<String>,
    pub file: File,
    pub temp: PathBuf,
    pub base: Mutex<Base>,
    // Keeps the base bytes in the cache for a merge while the file is open.
    pub base_pin: Mutex<Option<Pin>>,
    pub dirty: AtomicBool,
    pub writers: AtomicUsize,
    pub refs: AtomicUsize,
    // The user deleted the file while it was open: closing it saves nothing.
    pub unlinked: AtomicBool,
}

impl Drop for WorkFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.temp);
    }
}
