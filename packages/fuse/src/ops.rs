use crate::api::{IfMatch, Linked};
use crate::cache::Pin;
use crate::commit::note_staged;
use crate::error::Error;
use crate::fetch;
use crate::meta::{FileMeta, Kind, MetaError};
use crate::save::{save, Saved};
use crate::state::{now_secs, Local, Shared};
use crate::work::{Base, WorkFile};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::unix::fs::FileExt;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

// The file operations behind the FUSE handlers: blocking, no fuser types, errno on failure. The handlers run the slow
// ones on the worker pool.

pub enum Handle {
    Read { file: File, _pin: Option<Pin> },
    Work { work: Arc<WorkFile>, writing: bool },
    Local { file: File },
}

type Errno = i32;

fn errno(e: Error) -> Errno {
    e.errno()
}

fn io_errno(e: io::Error) -> Errno {
    e.raw_os_error().unwrap_or(libc::EIO)
}

fn meta_errno(e: MetaError) -> Errno {
    e.errno()
}

fn new_work(sh: &Shared, path: &str, base: Base, pin: Option<Pin>, dirty: bool) -> Result<WorkFile, Errno> {
    let temp = sh.next_file(&sh.work_dir);
    let file = OpenOptions::new().read(true).write(true).create_new(true).open(&temp).map_err(io_errno)?;
    Ok(WorkFile {
        path: Mutex::new(path.to_string()),
        file,
        temp,
        base: Mutex::new(base),
        base_pin: Mutex::new(pin),
        dirty: AtomicBool::new(dirty),
        writers: AtomicUsize::new(1),
        refs: AtomicUsize::new(1),
        unlinked: AtomicBool::new(false),
    })
}

// Joins the work file already open for `path`, if any. The count moves under the lock the release path uses.
fn share_work(sh: &Shared, path: &str, writing: bool) -> Option<Arc<WorkFile>> {
    let works = sh.works.lock().ok()?;
    let work = works.get(path)?.clone();
    work.refs.fetch_add(1, Ordering::SeqCst);
    if writing {
        work.writers.fetch_add(1, Ordering::SeqCst);
    }
    Some(work)
}

fn truncate_work(work: &WorkFile, size: u64) -> Result<(), Errno> {
    work.file.set_len(size).map_err(io_errno)?;
    work.dirty.store(true, Ordering::SeqCst);
    Ok(())
}

pub fn open_remote(sh: &Shared, path: &str, md5: &str, writing: bool, trunc: bool) -> Result<Handle, Errno> {
    if let Some(work) = share_work(sh, path, writing) {
        if writing && trunc {
            truncate_work(&work, 0)?;
        }
        return Ok(Handle::Work { work, writing });
    }
    if !writing {
        let opened = fetch::ensure(sh, path, md5).map_err(errno)?;
        return Ok(Handle::Read { file: opened.file, _pin: opened.pin });
    }
    // Writing starts from a temp copy of the cached bytes, or empty when the open truncates.
    let (source, pin) = if trunc {
        (None, sh.cache.get(md5).map(|(_, pin)| pin))
    } else {
        let opened = fetch::ensure(sh, path, md5).map_err(errno)?;
        (Some(opened.file), opened.pin)
    };
    let work = new_work(sh, path, Base::Md5(md5.to_string()), pin, trunc)?;
    if let Some(mut source) = source {
        io::copy(&mut source, &mut &work.file).map_err(io_errno)?;
    }
    let work = Arc::new(work);
    let mut works = sh.works.lock().map_err(|_| libc::EIO)?;
    if let Some(existing) = works.get(path) {
        existing.refs.fetch_add(1, Ordering::SeqCst);
        existing.writers.fetch_add(1, Ordering::SeqCst);
        return Ok(Handle::Work { work: existing.clone(), writing: true });
    }
    works.insert(path.to_string(), work.clone());
    Ok(Handle::Work { work, writing: true })
}

pub fn open_local(sh: &Shared, path: &str, flags: i32) -> Result<File, Errno> {
    let local = sh.locals.lock().map_err(|_| libc::EIO)?.get(path).cloned().ok_or(libc::ENOENT)?;
    let writing = flags & libc::O_ACCMODE != libc::O_RDONLY;
    OpenOptions::new().read(true).write(writing).truncate(writing && flags & libc::O_TRUNC != 0).open(local.file).map_err(io_errno)
}

// A new file. Scratch names live in the scratch folder; everything else starts a work file saved on close.
pub fn create_file(sh: &Shared, path: &str) -> Result<Handle, Errno> {
    sh.check_writable()?;
    let mtime = now_secs();
    if sh.is_local(path, false) {
        let scratch = sh.next_file(&sh.scratch);
        let file = OpenOptions::new().read(true).write(true).create_new(true).open(&scratch).map_err(io_errno)?;
        sh.meta.lock().map_err(|_| libc::EIO)?.put_file(path, FileMeta { size: 0, md5: String::new(), mtime, local: true }).map_err(meta_errno)?;
        sh.locals.lock().map_err(|_| libc::EIO)?.insert(path.to_string(), Local { file: scratch, origin: None });
        return Ok(Handle::Local { file });
    }
    // A file made where a renamed-away original stood replaces that original instead of duplicating it.
    let taken = sh.tombs.lock().map_err(|_| libc::EIO)?.remove(path);
    let pin = taken.as_deref().and_then(|md5| sh.cache.get(md5)).map(|(_, pin)| pin);
    let base = taken.map_or(Base::Absent, Base::Md5);
    let work = Arc::new(new_work(sh, path, base, pin, true)?);
    sh.meta.lock().map_err(|_| libc::EIO)?.put_file(path, FileMeta { size: 0, md5: String::new(), mtime, local: false }).map_err(meta_errno)?;
    sh.works.lock().map_err(|_| libc::EIO)?.insert(path.to_string(), work.clone());
    Ok(Handle::Work { work, writing: true })
}

pub fn refresh_from_server(sh: &Shared, path: &str) {
    let Ok(found) = sh.api.download_of(path) else { return };
    let Ok(mut meta) = sh.meta.lock() else { return };
    match found {
        Some(d) => {
            let _ = meta.put_file(path, FileMeta { size: d.size_bytes.unwrap_or(0), md5: d.checksum.unwrap_or_default(), mtime: now_secs(), local: false });
        }
        None => {
            let _ = meta.remove_file(path);
        }
    }
}

// Saves a dirty work file. The temp is copied first when someone may still write to it, so the bytes and their md5 agree.
// A flush of a still-empty file waits for the final close: a shell closes a duplicated descriptor before it writes.
pub fn flush_work(sh: &Shared, work: &WorkFile, final_close: bool) {
    if work.unlinked.load(Ordering::SeqCst) {
        return;
    }
    if !final_close && work.file.metadata().map_or(false, |m| m.len() == 0) {
        return;
    }
    if !work.dirty.swap(false, Ordering::SeqCst) {
        return;
    }
    let Ok(path) = work.path.lock().map(|p| p.clone()) else { return };
    let _gate = sh.gate.enter(&path);
    let Ok(base) = work.base.lock().map(|b| b.clone()) else { return };
    let writing_on = work.writers.load(Ordering::SeqCst) > 0;
    let snapshot = sh.next_file(&sh.work_dir);
    let source = if writing_on && copy_with_time(&work.temp, &snapshot) { snapshot.clone() } else { work.temp.clone() };
    let saved = save(sh, &path, &source, &base);
    let _ = fs::remove_file(&snapshot);
    match &saved {
        Saved::Uploaded(md5) => rebase(sh, work, Base::Md5(md5.clone())),
        Saved::Merged(md5) => {
            rebase(sh, work, Base::Md5(md5.clone()));
            if writing_on {
                reload_work(sh, work, md5);
            }
        }
        Saved::Copy(_) => {
            let theirs = sh.meta.lock().ok().and_then(|m| m.file(&path).map(|f| f.md5.clone()));
            match theirs {
                Some(md5) => {
                    rebase(sh, work, Base::Md5(md5.clone()));
                    if writing_on {
                        reload_work(sh, work, &md5);
                    }
                }
                None => rebase(sh, work, Base::Absent),
            }
        }
        Saved::Queued => {}
    }
}

// The copy keeps the original's modified time, which is the time the file reports.
fn copy_with_time(from: &std::path::Path, to: &std::path::Path) -> bool {
    let copied = fs::copy(from, to).is_ok();
    let stamped = fs::metadata(from).and_then(|m| m.modified()).and_then(|t| File::options().write(true).open(to)?.set_modified(t)).is_ok();
    copied && stamped
}

fn rebase(sh: &Shared, work: &WorkFile, base: Base) {
    let pin = base.md5().and_then(|md5| sh.cache.get(md5)).map(|(_, pin)| pin);
    if let (Ok(mut slot), Ok(mut held)) = (work.base.lock(), work.base_pin.lock()) {
        *slot = base;
        *held = pin;
    }
}

// The server now holds other bytes under this name: an open file shows them, so the next save starts from them.
fn reload_work(sh: &Shared, work: &WorkFile, md5: &str) {
    let Some((cached, _pin)) = sh.cache.get(md5) else { return };
    if work.file.set_len(0).is_err() {
        return;
    }
    let mut offset = 0u64;
    let mut buffer = vec![0u8; 64 * 1024];
    while let Ok(n) = cached.read_at(&mut buffer, offset) {
        if n == 0 || work.file.write_all_at(&buffer[..n], offset).is_err() {
            break;
        }
        offset += n as u64;
    }
}

// One handle on a work file closes. The last writer saves; the last handle forgets the file.
pub fn release_work(sh: &Shared, work: &Arc<WorkFile>, writing: bool) {
    if writing {
        work.writers.fetch_sub(1, Ordering::SeqCst);
    }
    if writing && work.writers.load(Ordering::SeqCst) == 0 {
        flush_work(sh, work, true);
    }
    let Ok(mut works) = sh.works.lock() else { return };
    if work.refs.fetch_sub(1, Ordering::SeqCst) == 1 {
        let path = work.path.lock().map(|p| p.clone()).unwrap_or_default();
        if works.get(&path).is_some_and(|w| Arc::ptr_eq(w, work)) {
            works.remove(&path);
        }
    }
}

pub fn truncate_path(sh: &Shared, path: &str, size: u64) -> Result<(), Errno> {
    sh.check_writable()?;
    let (file, local) = {
        let meta = sh.meta.lock().map_err(|_| libc::EIO)?;
        let file = meta.file(path).cloned().ok_or(libc::ENOENT)?;
        (file.clone(), file.local)
    };
    if local {
        return open_local(sh, path, libc::O_WRONLY).and_then(|f| f.set_len(size).map_err(io_errno));
    }
    let Handle::Work { work, .. } = open_remote(sh, path, &file.md5, true, false)? else { return Err(libc::EIO) };
    let result = truncate_work(&work, size);
    release_work(sh, &work, true);
    result
}

pub fn unlink(sh: &Shared, path: &str) -> Result<(), Errno> {
    sh.check_writable()?;
    let file = sh.meta.lock().map_err(|_| libc::EIO)?.file(path).cloned().ok_or(libc::ENOENT)?;
    if file.local {
        return unlink_local(sh, path);
    }
    if !file.md5.is_empty() {
        let result = sh.api.delete(path, &file.md5);
        sh.noted_denied(&result);
        match result {
            Ok(Linked::Done) => {
                sh.committer.staged_delete(path);
                note_staged(sh);
            }
            Ok(Linked::Changed) => {
                refresh_from_server(sh, path);
                return Err(libc::EBUSY);
            }
            Err(e) => return Err(errno(e)),
        }
    }
    // The delete went through: bytes waiting to be sent are dropped, and an open copy is not saved again.
    sh.unsent.cancel(path);
    if let Some(work) = sh.works.lock().map_err(|_| libc::EIO)?.remove(path) {
        work.unlinked.store(true, Ordering::SeqCst);
    }
    sh.meta.lock().map_err(|_| libc::EIO)?.remove_file(path).map_err(meta_errno)
}

fn unlink_local(sh: &Shared, path: &str) -> Result<(), Errno> {
    let local = sh.locals.lock().map_err(|_| libc::EIO)?.remove(path);
    sh.meta.lock().map_err(|_| libc::EIO)?.remove_file(path).map_err(meta_errno)?;
    let Some(local) = local else { return Ok(()) };
    let _ = fs::remove_file(&local.file);
    // The scratch name was a remote file's backup: removing it is deleting that file, unless something replaced it.
    if let Some((origin, md5)) = local.origin {
        let still_gone = sh.tombs.lock().map_err(|_| libc::EIO)?.remove(&origin).as_deref() == Some(md5.as_str());
        if still_gone && sh.api.delete(&origin, &md5).is_ok_and(|done| done == Linked::Done) {
            sh.committer.staged_delete(&origin);
            note_staged(sh);
        }
    }
    Ok(())
}

pub fn rename(sh: &Shared, from: &str, to: &str, no_replace: bool) -> Result<(), Errno> {
    sh.check_writable()?;
    if from == to {
        return Ok(());
    }
    if to.starts_with(&format!("{from}/")) {
        return Err(libc::EINVAL);
    }
    let (src_dir, dst) = {
        let meta = sh.meta.lock().map_err(|_| libc::EIO)?;
        let src = meta.by_path(from).ok_or(libc::ENOENT)?;
        let dst = meta.by_path(to).map(|n| (matches!(n.kind, Kind::Dir { .. }), !meta.children(n.ino).is_empty()));
        (matches!(src.kind, Kind::Dir { .. }), dst)
    };
    match dst {
        Some(_) if no_replace => return Err(libc::EEXIST),
        Some((true, _)) if !src_dir => return Err(libc::EISDIR),
        Some((false, _)) if src_dir => return Err(libc::ENOTDIR),
        Some((true, true)) => return Err(libc::ENOTEMPTY),
        Some((true, false)) => sh.meta.lock().map_err(|_| libc::EIO)?.rmdir(to).map_err(meta_errno)?,
        _ => {}
    }
    let ino = sh.meta.lock().map_err(|_| libc::EIO)?.by_path(from).map(|n| n.ino);
    if src_dir {
        rename_dir(sh, from, to)?;
        if let Some(ino) = ino {
            sh.meta.lock().map_err(|_| libc::EIO)?.reassign(to, ino);
        }
        Ok(())
    } else {
        move_file(sh, from, to)
    }
}

// A folder goes file by file. If it stops halfway, some files exist under both names and none are lost.
fn rename_dir(sh: &Shared, from: &str, to: &str) -> Result<(), Errno> {
    let (files, dirs) = {
        let meta = sh.meta.lock().map_err(|_| libc::EIO)?;
        (meta.files_under(from), meta.explicit_dirs_under(from))
    };
    let renamed = |path: &str| format!("{to}{}", &path[from.len()..]);
    if files.is_empty() {
        sh.meta.lock().map_err(|_| libc::EIO)?.mkdir(to).map_err(meta_errno)?;
    }
    for (path, _) in &files {
        move_file(sh, path, &renamed(path))?;
    }
    let mut meta = sh.meta.lock().map_err(|_| libc::EIO)?;
    for dir in &dirs {
        let _ = meta.mkdir(&renamed(dir));
    }
    for dir in dirs.iter().rev() {
        let _ = meta.rmdir(dir);
    }
    let _ = meta.rmdir(from);
    Ok(())
}

fn open_work_of(sh: &Shared, path: &str) -> Option<Arc<WorkFile>> {
    let works = sh.works.lock().ok()?;
    works.get(path).filter(|work| work.refs.load(Ordering::SeqCst) > 0).cloned()
}

// A file renamed while a program still has it open (GNOME's atomic save renames its temp before closing it). The open
// file moves to the new name and is saved there when it closes, against the md5 of whatever that name holds now.
fn move_open_work(sh: &Shared, from: &str, to: &str, work: &Arc<WorkFile>, src: &FileMeta) -> Result<(), Errno> {
    if sh.is_local(to, false) {
        return Err(libc::EBUSY);
    }
    let held = sh.meta.lock().map_err(|_| libc::EIO)?.file(to).cloned();
    let taken = sh.tombs.lock().map_err(|_| libc::EIO)?.remove(to);
    let base = match (&held, taken) {
        (Some(d), _) if !d.md5.is_empty() && !d.local => Base::Md5(d.md5.clone()),
        (_, Some(md5)) => Base::Md5(md5),
        _ => Base::Absent,
    };
    {
        let mut works = sh.works.lock().map_err(|_| libc::EIO)?;
        if works.contains_key(to) {
            return Err(libc::EBUSY);
        }
        works.remove(from);
        works.insert(to.to_string(), work.clone());
    }
    rebase(sh, work, base);
    *work.path.lock().map_err(|_| libc::EIO)? = to.to_string();
    work.dirty.store(true, Ordering::SeqCst);
    if src.md5.is_empty() {
        let _ = sh.meta.lock().map_err(|_| libc::EIO)?.remove_file(from);
    } else {
        delete_source(sh, from, &src.md5)?;
    }
    if held.is_none() {
        let mut meta = sh.meta.lock().map_err(|_| libc::EIO)?;
        meta.put_file(to, FileMeta { size: src.size, md5: String::new(), mtime: now_secs(), local: false }).map_err(meta_errno)?;
    }
    Ok(())
}

fn move_file(sh: &Shared, from: &str, to: &str) -> Result<(), Errno> {
    let ino = sh.meta.lock().map_err(|_| libc::EIO)?.by_path(from).map(|n| n.ino);
    let moved = move_file_inner(sh, from, to);
    if let (Ok(()), Some(ino)) = (&moved, ino) {
        sh.meta.lock().map_err(|_| libc::EIO)?.reassign(to, ino);
    }
    moved
}

fn move_file_inner(sh: &Shared, from: &str, to: &str) -> Result<(), Errno> {
    // A save of the source still in flight finishes first, so its md5 is known.
    drop(sh.gate.enter(from));
    let src = sh.meta.lock().map_err(|_| libc::EIO)?.file(from).cloned().ok_or(libc::ENOENT)?;
    let to_local = sh.is_local(to, false);
    if src.local {
        return if to_local { move_local(sh, from, to) } else { publish_local(sh, from, to) };
    }
    if let Some(work) = open_work_of(sh, from) {
        return move_open_work(sh, from, to, &work, &src);
    }
    if src.md5.is_empty() {
        return Err(libc::EBUSY);
    }
    if to_local {
        return hide_remote(sh, from, to, &src);
    }
    let existing = sh.meta.lock().map_err(|_| libc::EIO)?.file(to).cloned();
    match existing {
        Some(dst) => replace_existing(sh, from, to, &src, &dst),
        None => copy_then_delete(sh, from, to, &src),
    }
}

// Rename onto an existing file is a save of the source's bytes onto it, so a collision merges or becomes a conflict copy.
fn replace_existing(sh: &Shared, from: &str, to: &str, src: &FileMeta, dst: &FileMeta) -> Result<(), Errno> {
    let opened = fetch::ensure(sh, from, &src.md5).map_err(errno)?;
    if opened.pin.is_none() {
        return Err(libc::EIO);
    }
    let base = if dst.local || dst.md5.is_empty() { Base::Absent } else { Base::Md5(dst.md5.clone()) };
    let saved = {
        let _gate = sh.gate.enter(to);
        save(sh, to, &sh.cache.path_of(&opened.md5), &base)
    };
    if saved == Saved::Queued {
        return Err(libc::EIO);
    }
    delete_source(sh, from, &src.md5)
}

fn copy_then_delete(sh: &Shared, from: &str, to: &str, src: &FileMeta) -> Result<(), Errno> {
    let copied = sh.api.copy(from, to, &IfMatch::Absent);
    sh.noted_denied(&copied);
    match copied {
        Ok(Linked::Done) => {
            sh.meta.lock().map_err(|_| libc::EIO)?.put_file(to, FileMeta { mtime: now_secs(), ..src.clone() }).map_err(meta_errno)?;
            sh.committer.staged_put(to, &src.md5);
            note_staged(sh);
            delete_source(sh, from, &src.md5)
        }
        Ok(Linked::Changed) => {
            // The destination appeared meanwhile: this is a replace after all.
            refresh_from_server(sh, to);
            let dst = sh.meta.lock().map_err(|_| libc::EIO)?.file(to).cloned().ok_or(libc::EAGAIN)?;
            replace_existing(sh, from, to, src, &dst)
        }
        Err(e) => Err(errno(e)),
    }
}

// The source goes with a precondition. If someone changed it meanwhile it stays, with their version.
fn delete_source(sh: &Shared, from: &str, md5: &str) -> Result<(), Errno> {
    match sh.api.delete(from, md5) {
        Ok(Linked::Done) => {
            sh.committer.staged_delete(from);
            note_staged(sh);
            sh.meta.lock().map_err(|_| libc::EIO)?.remove_file(from).map_err(meta_errno)
        }
        Ok(Linked::Changed) => {
            refresh_from_server(sh, from);
            Ok(())
        }
        Err(e) => Err(errno(e)),
    }
}

fn drop_local(sh: &Shared, path: &str) {
    if let Some(old) = sh.locals.lock().ok().and_then(|mut l| l.remove(path)) {
        let _ = fs::remove_file(old.file);
    }
    if let Ok(mut meta) = sh.meta.lock() {
        let _ = meta.remove_file(path);
    }
}

fn move_local(sh: &Shared, from: &str, to: &str) -> Result<(), Errno> {
    if sh.meta.lock().map_err(|_| libc::EIO)?.file(to).is_some_and(|f| f.local) {
        drop_local(sh, to);
    }
    let moved = sh.locals.lock().map_err(|_| libc::EIO)?.remove(from);
    if let Some(local) = moved {
        sh.locals.lock().map_err(|_| libc::EIO)?.insert(to.to_string(), local);
    }
    sh.meta.lock().map_err(|_| libc::EIO)?.rename_free(from, to).map_err(meta_errno)
}

// A scratch file takes a real name (an editor's backup renamed back, or a temp renamed over the file): a save.
fn publish_local(sh: &Shared, from: &str, to: &str) -> Result<(), Errno> {
    let local = sh.locals.lock().map_err(|_| libc::EIO)?.get(from).cloned().ok_or(libc::ENOENT)?;
    let existing = sh.meta.lock().map_err(|_| libc::EIO)?.file(to).cloned();
    let taken = sh.tombs.lock().map_err(|_| libc::EIO)?.remove(to);
    let base = match (existing, taken) {
        (Some(f), _) if !f.md5.is_empty() => Base::Md5(f.md5),
        (_, Some(md5)) => Base::Md5(md5),
        _ => Base::Absent,
    };
    {
        let _gate = sh.gate.enter(to);
        save(sh, to, &local.file, &base);
    }
    drop_local(sh, from);
    Ok(())
}

// A remote file renamed to a scratch name (an editor's backup): the bytes move to scratch, the server is not touched.
// The original is remembered, so a file made at its name replaces it, and deleting the backup deletes it.
fn hide_remote(sh: &Shared, from: &str, to: &str, src: &FileMeta) -> Result<(), Errno> {
    let opened = fetch::ensure(sh, from, &src.md5).map_err(errno)?;
    let scratch = sh.next_file(&sh.scratch);
    let mut source = opened.file;
    let mut copy = File::create(&scratch).map_err(io_errno)?;
    io::copy(&mut source, &mut copy).map_err(io_errno)?;
    if sh.meta.lock().map_err(|_| libc::EIO)?.file(to).is_some_and(|f| f.local) {
        drop_local(sh, to);
    }
    sh.tombs.lock().map_err(|_| libc::EIO)?.insert(from.to_string(), src.md5.clone());
    let mut meta = sh.meta.lock().map_err(|_| libc::EIO)?;
    meta.remove_file(from).map_err(meta_errno)?;
    meta.put_file(to, FileMeta { size: src.size, md5: String::new(), mtime: src.mtime, local: true }).map_err(meta_errno)?;
    drop(meta);
    sh.locals.lock().map_err(|_| libc::EIO)?.insert(to.to_string(), Local { file: scratch, origin: Some((from.to_string(), src.md5.clone())) });
    Ok(())
}
