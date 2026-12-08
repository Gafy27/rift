use crate::meta::{join, Kind, Node};
use crate::ops::{self, Handle};
use crate::pool::Pool;
use crate::state::Shared;
use fuser::consts::{FOPEN_DIRECT_IO, FUSE_ATOMIC_O_TRUNC};
use fuser::{FileAttr, FileType, Filesystem, KernelConfig, ReplyAttr, ReplyCreate, ReplyData, ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyStatfs, ReplyWrite, ReplyXattr, Request, TimeOrNow};
use std::collections::HashMap;
use std::ffi::{CString, OsStr};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

// The FUSE handlers. Metadata operations answer from memory; the ones that touch the network run on the worker pool.

const BLOCK: u64 = 512;
const IO_SIZE: u32 = 4096;
const WRITE_BITS: u16 = 0o222;
const DIR_LINKS: u32 = 2;
const FIRST_HANDLE: u64 = 1;

#[derive(Default)]
struct Handles {
    next: AtomicU64,
    open: Mutex<HashMap<u64, Arc<Handle>>>,
}

impl Handles {
    fn add(&self, handle: Handle) -> u64 {
        let fh = FIRST_HANDLE + self.next.fetch_add(1, Ordering::Relaxed);
        self.open.lock().unwrap_or_else(|e| e.into_inner()).insert(fh, Arc::new(handle));
        fh
    }

    fn get(&self, fh: u64) -> Option<Arc<Handle>> {
        self.open.lock().unwrap_or_else(|e| e.into_inner()).get(&fh).cloned()
    }

    fn take(&self, fh: u64) -> Option<Arc<Handle>> {
        self.open.lock().unwrap_or_else(|e| e.into_inner()).remove(&fh)
    }
}

pub struct RiftFs {
    sh: Arc<Shared>,
    pool: Arc<Pool>,
    handles: Arc<Handles>,
}

impl RiftFs {
    pub fn new(sh: Arc<Shared>, pool: Arc<Pool>) -> RiftFs {
        RiftFs { sh, pool, handles: Arc::new(Handles::default()) }
    }

    fn ttl(&self) -> Duration {
        self.sh.spec.settings.kernel_ttl()
    }

    fn node(&self, ino: u64) -> Option<Node> {
        self.sh.meta.lock().unwrap_or_else(|e| e.into_inner()).get(ino).cloned()
    }

    fn node_at(&self, path: &str) -> Option<Node> {
        self.sh.meta.lock().unwrap_or_else(|e| e.into_inner()).by_path(path).cloned()
    }

    fn attr(&self, node: &Node) -> FileAttr {
        attr_of(&self.sh, node)
    }

    // The full path of `name` under folder `parent`.
    fn path_of(&self, parent: u64, name: &OsStr) -> Result<String, i32> {
        let name = name.to_str().ok_or(libc::EINVAL)?;
        let dir = self.node(parent).ok_or(libc::ENOENT)?;
        match dir.kind {
            Kind::Dir { .. } => Ok(join(&dir.path, name)),
            Kind::File(_) => Err(libc::ENOTDIR),
        }
    }
}

// Size and modified time of a file open for writing, or of a scratch file; the tree's values are stale for both.
fn live_stat(sh: &Shared, path: &str) -> Option<(u64, i64)> {
    let file_stat = |meta: std::fs::Metadata| {
        let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
        Some((meta.len(), modified))
    };
    if let Some(work) = sh.works.lock().ok()?.get(path) {
        return file_stat(work.file.metadata().ok()?);
    }
    let scratch = sh.locals.lock().ok()?.get(path)?.file.clone();
    file_stat(std::fs::metadata(scratch).ok()?)
}

fn attr_of(sh: &Shared, node: &Node) -> FileAttr {
    let settings = &sh.spec.settings;
    let (kind, size, mtime, mode, links) = match &node.kind {
        Kind::Dir { .. } => (FileType::Directory, 0, sh.started_secs, settings.dir_mode, DIR_LINKS),
        Kind::File(f) => {
            let (size, mtime) = live_stat(sh, &node.path).unwrap_or((f.size, f.mtime));
            (FileType::RegularFile, size, mtime, settings.file_mode, 1)
        }
    };
    let perm = if sh.check_writable().is_err() { mode & !WRITE_BITS } else { mode };
    let time = UNIX_EPOCH + Duration::from_secs(mtime.max(0) as u64);
    FileAttr {
        ino: node.ino,
        size,
        blocks: size.div_ceil(BLOCK),
        atime: time,
        mtime: time,
        ctime: time,
        crtime: time,
        kind,
        perm,
        nlink: links,
        uid: sh.uid,
        gid: sh.gid,
        rdev: 0,
        blksize: IO_SIZE,
        flags: 0,
    }
}

fn kind_of(node: &Node) -> FileType {
    match node.kind {
        Kind::Dir { .. } => FileType::Directory,
        Kind::File(_) => FileType::RegularFile,
    }
}

fn read_full(file: &std::fs::File, offset: u64, size: usize) -> std::io::Result<Vec<u8>> {
    let mut buffer = vec![0u8; size];
    let mut filled = 0;
    while filled < size {
        let n = file.read_at(&mut buffer[filled..], offset + filled as u64)?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buffer.truncate(filled);
    Ok(buffer)
}

fn result_label(result: &Result<(), i32>) -> String {
    match result {
        Ok(()) => "ok".to_string(),
        Err(errno) => format!("errno {errno}"),
    }
}

impl Filesystem for RiftFs {
    // O_TRUNC arrives in open, so an overwrite is one save and not an empty save followed by the real one.
    fn init(&mut self, _req: &Request<'_>, config: &mut KernelConfig) -> Result<(), libc::c_int> {
        let _ = config.add_capabilities(FUSE_ATOMIC_O_TRUNC);
        Ok(())
    }

    fn lookup(&mut self, _req: &Request<'_>, parent: u64, name: &OsStr, reply: ReplyEntry) {
        let Some(name) = name.to_str() else { return reply.error(libc::EINVAL) };
        let found = self.sh.meta.lock().unwrap_or_else(|e| e.into_inner()).child(parent, name).cloned();
        match found {
            Some(node) => reply.entry(&self.ttl(), &self.attr(&node), 0),
            None => reply.error(libc::ENOENT),
        }
    }

    fn getattr(&mut self, _req: &Request<'_>, ino: u64, _fh: Option<u64>, reply: ReplyAttr) {
        match self.node(ino) {
            Some(node) => reply.attr(&self.ttl(), &self.attr(&node)),
            None => reply.error(libc::ENOENT),
        }
    }

    // Only a size changes anything. chmod and utimens are accepted and ignored (v1).
    #[allow(clippy::too_many_arguments)]
    fn setattr(&mut self, _req: &Request<'_>, ino: u64, _mode: Option<u32>, _uid: Option<u32>, _gid: Option<u32>, size: Option<u64>, _atime: Option<TimeOrNow>, _mtime: Option<TimeOrNow>, _ctime: Option<std::time::SystemTime>, fh: Option<u64>, _crtime: Option<std::time::SystemTime>, _chgtime: Option<std::time::SystemTime>, _bkuptime: Option<std::time::SystemTime>, _flags: Option<u32>, reply: ReplyAttr) {
        let Some(node) = self.node(ino) else { return reply.error(libc::ENOENT) };
        let Some(size) = size else { return reply.attr(&self.ttl(), &self.attr(&node)) };
        if matches!(node.kind, Kind::Dir { .. }) {
            return reply.error(libc::EISDIR);
        }
        if let Err(errno) = self.sh.check_writable() {
            return reply.error(errno);
        }
        if let Some(handle) = fh.and_then(|fh| self.handles.get(fh)) {
            let done = match &*handle {
                Handle::Work { work, writing: true } => work.file.set_len(size).map(|_| work.dirty.store(true, Ordering::SeqCst)),
                Handle::Local { file } => file.set_len(size),
                _ => Err(std::io::Error::from_raw_os_error(libc::EBADF)),
            };
            return match done {
                Ok(()) => reply.attr(&self.ttl(), &self.attr(&node)),
                Err(e) => reply.error(e.raw_os_error().unwrap_or(libc::EIO)),
            };
        }
        let (sh, ttl) = (self.sh.clone(), self.ttl());
        self.pool.run(move || {
            let result = ops::truncate_path(&sh, &node.path, size);
            match result.map(|_| sh.meta.lock().unwrap_or_else(|e| e.into_inner()).by_path(&node.path).cloned()) {
                Ok(Some(fresh)) => reply.attr(&ttl, &attr_of(&sh, &fresh)),
                Ok(None) => reply.error(libc::ENOENT),
                Err(errno) => reply.error(errno),
            }
        });
    }

    fn readdir(&mut self, _req: &Request<'_>, ino: u64, _fh: u64, offset: i64, mut reply: ReplyDirectory) {
        let (dir, kids) = {
            let meta = self.sh.meta.lock().unwrap_or_else(|e| e.into_inner());
            (meta.get(ino).cloned(), meta.children(ino).into_iter().cloned().collect::<Vec<Node>>())
        };
        let Some(dir) = dir else { return reply.error(libc::ENOENT) };
        if !matches!(dir.kind, Kind::Dir { .. }) {
            return reply.error(libc::ENOTDIR);
        }
        let mut entries = vec![(ino, FileType::Directory, ".".to_string()), (dir.parent, FileType::Directory, "..".to_string())];
        entries.extend(kids.iter().map(|k| (k.ino, kind_of(k), k.name.clone())));
        for (at, (ino, kind, name)) in entries.into_iter().enumerate().skip(offset.max(0) as usize) {
            if reply.add(ino, at as i64 + 1, kind, name) {
                break;
            }
        }
        reply.ok();
    }

    fn open(&mut self, _req: &Request<'_>, ino: u64, flags: i32, reply: ReplyOpen) {
        let Some(node) = self.node(ino) else { return reply.error(libc::ENOENT) };
        let Kind::File(file) = &node.kind else { return reply.error(libc::EISDIR) };
        let writing = flags & libc::O_ACCMODE != libc::O_RDONLY;
        let trunc = flags & libc::O_TRUNC != 0;
        let open_flags = if writing { FOPEN_DIRECT_IO } else { 0 };
        if file.local {
            return match ops::open_local(&self.sh, &node.path, flags) {
                Ok(file) => reply.opened(self.handles.add(Handle::Local { file }), open_flags),
                Err(errno) => reply.error(errno),
            };
        }
        if writing {
            if let Err(errno) = self.sh.check_writable() {
                return reply.error(errno);
            }
        }
        let (sh, handles, md5) = (self.sh.clone(), self.handles.clone(), file.md5.clone());
        self.pool.run(move || {
            let started = Instant::now();
            let result = ops::open_remote(&sh, &node.path, &md5, writing, trunc);
            sh.log.op("open", &node.path, if result.is_ok() { "ok" } else { "failed" }, started);
            match result {
                Ok(handle) => reply.opened(handles.add(handle), open_flags),
                Err(errno) => reply.error(errno),
            }
        });
    }

    fn create(&mut self, _req: &Request<'_>, parent: u64, name: &OsStr, _mode: u32, _umask: u32, _flags: i32, reply: ReplyCreate) {
        let path = match self.path_of(parent, name) {
            Ok(path) => path,
            Err(errno) => return reply.error(errno),
        };
        if self.node_at(&path).is_some() {
            return reply.error(libc::EEXIST);
        }
        match ops::create_file(&self.sh, &path) {
            Ok(handle) => match self.node_at(&path) {
                Some(node) => reply.created(&self.ttl(), &self.attr(&node), 0, self.handles.add(handle), FOPEN_DIRECT_IO),
                None => reply.error(libc::EIO),
            },
            Err(errno) => reply.error(errno),
        }
    }

    fn read(&mut self, _req: &Request<'_>, _ino: u64, fh: u64, offset: i64, size: u32, _flags: i32, _lock: Option<u64>, reply: ReplyData) {
        let Some(handle) = self.handles.get(fh) else { return reply.error(libc::EBADF) };
        let file = match &*handle {
            Handle::Read { file, .. } | Handle::Local { file } => file,
            Handle::Work { work, .. } => &work.file,
        };
        match read_full(file, offset.max(0) as u64, size as usize) {
            Ok(bytes) => reply.data(&bytes),
            Err(e) => reply.error(e.raw_os_error().unwrap_or(libc::EIO)),
        }
    }

    fn write(&mut self, _req: &Request<'_>, _ino: u64, fh: u64, offset: i64, data: &[u8], _write_flags: u32, _flags: i32, _lock: Option<u64>, reply: ReplyWrite) {
        if let Err(errno) = self.sh.check_writable() {
            return reply.error(errno);
        }
        let Some(handle) = self.handles.get(fh) else { return reply.error(libc::EBADF) };
        if offset < 0 || offset as u64 + data.len() as u64 > self.sh.spec.settings.max_file_bytes {
            return reply.error(if offset < 0 { libc::EINVAL } else { libc::EFBIG });
        }
        let written = match &*handle {
            Handle::Work { work, writing: true } => work.file.write_all_at(data, offset as u64).map(|_| work.dirty.store(true, Ordering::SeqCst)),
            Handle::Local { file } => file.write_all_at(data, offset as u64),
            _ => Err(std::io::Error::from_raw_os_error(libc::EBADF)),
        };
        match written {
            Ok(()) => reply.written(data.len() as u32),
            Err(e) => reply.error(e.raw_os_error().unwrap_or(libc::EIO)),
        }
    }

    // Close saves: the closing program waits for the upload, and always gets 0 once the bytes are safe.
    fn flush(&mut self, _req: &Request<'_>, _ino: u64, fh: u64, _lock: u64, reply: ReplyEmpty) {
        let Some(handle) = self.handles.get(fh) else { return reply.ok() };
        let Handle::Work { work, writing: true } = &*handle else { return reply.ok() };
        let (sh, work) = (self.sh.clone(), work.clone());
        self.pool.run(move || {
            ops::flush_work(&sh, &work, false);
            reply.ok();
        });
    }

    fn release(&mut self, _req: &Request<'_>, _ino: u64, fh: u64, _flags: i32, _lock: Option<u64>, _flush: bool, reply: ReplyEmpty) {
        reply.ok();
        let Some(handle) = self.handles.take(fh) else { return };
        let Handle::Work { work, writing } = &*handle else { return };
        let (sh, work, writing) = (self.sh.clone(), work.clone(), *writing);
        self.pool.run(move || ops::release_work(&sh, &work, writing));
    }

    fn fsync(&mut self, _req: &Request<'_>, _ino: u64, _fh: u64, _datasync: bool, reply: ReplyEmpty) {
        reply.ok();
    }

    fn mkdir(&mut self, _req: &Request<'_>, parent: u64, name: &OsStr, _mode: u32, _umask: u32, reply: ReplyEntry) {
        if let Err(errno) = self.sh.check_writable() {
            return reply.error(errno);
        }
        let path = match self.path_of(parent, name) {
            Ok(path) => path,
            Err(errno) => return reply.error(errno),
        };
        let made = self.sh.meta.lock().unwrap_or_else(|e| e.into_inner()).mkdir(&path);
        match made.map(|ino| self.node(ino)) {
            Ok(Some(node)) => reply.entry(&self.ttl(), &self.attr(&node), 0),
            Ok(None) => reply.error(libc::EIO),
            Err(e) => reply.error(e.errno()),
        }
    }

    fn rmdir(&mut self, _req: &Request<'_>, parent: u64, name: &OsStr, reply: ReplyEmpty) {
        if let Err(errno) = self.sh.check_writable() {
            return reply.error(errno);
        }
        let path = match self.path_of(parent, name) {
            Ok(path) => path,
            Err(errno) => return reply.error(errno),
        };
        match self.sh.meta.lock().unwrap_or_else(|e| e.into_inner()).rmdir(&path) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e.errno()),
        }
    }

    fn unlink(&mut self, _req: &Request<'_>, parent: u64, name: &OsStr, reply: ReplyEmpty) {
        let path = match self.path_of(parent, name) {
            Ok(path) => path,
            Err(errno) => return reply.error(errno),
        };
        if self.node_at(&path).is_some_and(|n| matches!(n.kind, Kind::Dir { .. })) {
            return reply.error(libc::EISDIR);
        }
        let sh = self.sh.clone();
        self.pool.run(move || {
            let started = Instant::now();
            let result = ops::unlink(&sh, &path);
            sh.log.op("unlink", &path, &result_label(&result), started);
            match result {
                Ok(()) => reply.ok(),
                Err(errno) => reply.error(errno),
            }
        });
    }

    fn rename(&mut self, _req: &Request<'_>, parent: u64, name: &OsStr, new_parent: u64, new_name: &OsStr, flags: u32, reply: ReplyEmpty) {
        if flags & !libc::RENAME_NOREPLACE != 0 {
            return reply.error(libc::EINVAL);
        }
        let (from, to) = match (self.path_of(parent, name), self.path_of(new_parent, new_name)) {
            (Ok(from), Ok(to)) => (from, to),
            (Err(errno), _) | (_, Err(errno)) => return reply.error(errno),
        };
        let (sh, no_replace) = (self.sh.clone(), flags & libc::RENAME_NOREPLACE != 0);
        self.pool.run(move || {
            let started = Instant::now();
            let result = ops::rename(&sh, &from, &to, no_replace);
            sh.log.op("rename", &format!("{from} -> {to}"), &result_label(&result), started);
            match result {
                Ok(()) => reply.ok(),
                Err(errno) => reply.error(errno),
            }
        });
    }

    fn statfs(&mut self, _req: &Request<'_>, _ino: u64, reply: ReplyStatfs) {
        let Ok(dir) = CString::new(self.sh.spec.dirs.cache.as_os_str().as_bytes()) else { return reply.error(libc::EIO) };
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(dir.as_ptr(), &mut stat) } != 0 {
            return reply.error(libc::EIO);
        }
        reply.statfs(stat.f_blocks, stat.f_bfree, stat.f_bavail, stat.f_files, stat.f_ffree, stat.f_bsize as u32, stat.f_namemax as u32, stat.f_frsize as u32);
    }

    // Not in v1: xattrs, symlinks, hard links, special files.
    fn setxattr(&mut self, _req: &Request<'_>, _ino: u64, _name: &OsStr, _value: &[u8], _flags: i32, _position: u32, reply: ReplyEmpty) {
        reply.error(libc::ENOTSUP);
    }

    fn getxattr(&mut self, _req: &Request<'_>, _ino: u64, _name: &OsStr, _size: u32, reply: ReplyXattr) {
        reply.error(libc::ENOTSUP);
    }

    fn listxattr(&mut self, _req: &Request<'_>, _ino: u64, _size: u32, reply: ReplyXattr) {
        reply.error(libc::ENOTSUP);
    }

    fn removexattr(&mut self, _req: &Request<'_>, _ino: u64, _name: &OsStr, reply: ReplyEmpty) {
        reply.error(libc::ENOTSUP);
    }

    fn symlink(&mut self, _req: &Request<'_>, _parent: u64, _link_name: &OsStr, _target: &Path, reply: ReplyEntry) {
        reply.error(libc::ENOTSUP);
    }

    fn link(&mut self, _req: &Request<'_>, _ino: u64, _new_parent: u64, _new_name: &OsStr, reply: ReplyEntry) {
        reply.error(libc::ENOTSUP);
    }

    fn mknod(&mut self, _req: &Request<'_>, _parent: u64, _name: &OsStr, _mode: u32, _umask: u32, _rdev: u32, reply: ReplyEntry) {
        reply.error(libc::ENOTSUP);
    }
}
