mod api;
mod cache;
mod commit;
mod creds;
mod error;
mod fetch;
mod fs;
mod log;
mod merge;
mod meta;
mod ops;
mod poll;
mod pool;
mod rules;
mod save;
mod spec;
mod state;
mod status;
mod unsent;
mod work;

use api::Api;
use cache::Cache;
use fuser::MountOption;
use log::Log;
use meta::Meta;
use pool::Pool;
use rules::Rules;
use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
use signal_hook::iterator::Signals;
use spec::Spec;
use state::Shared;
use status::{State, Status};
use std::fs as stdfs;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use unsent::Unsent;

// rift-fuse SPEC.json: the process behind `rift mount`. It mounts one branch and runs until it is unmounted.

const FS_TYPE: &str = "rift";
const SPEC_FILE_ARG: usize = 1;
const STATUS_FILE: &str = "status.json";
const LOG_FILE: &str = "mount.log";
const SCRATCH_DIR: &str = "scratch";
const WORK_DIR: &str = "work";
const UNSENT_DIR: &str = "unsent";
const UMOUNT_TIMEOUT_FILE: &str = "umount-timeout-ms";
const WATCH_INTERVAL: Duration = Duration::from_secs(2);
const WATCH_GRACE: Duration = Duration::from_secs(5);

fn main() {
    match run() {
        Ok(()) => {}
        Err(message) => {
            eprintln!("rift-fuse: {message}");
            std::process::exit(1);
        }
    }
}

// What `mount` and `findmnt` show as the source: the space and branch, and a colon so it can never be read as a folder
// (a bare `rift` is shown as $PWD/rift whenever such a folder exists). Commas and spaces would break the option string.
fn fs_name(space: &str, branch: &str) -> String {
    let clean = |text: &str| text.chars().map(|c| if c == ',' || c.is_whitespace() || c.is_control() { '_' } else { c }).collect::<String>();
    format!("{FS_TYPE}:{}/{}", clean(space), clean(branch))
}

fn fresh_dir(path: &Path) -> Result<(), String> {
    let _ = stdfs::remove_dir_all(path);
    stdfs::create_dir_all(path).map_err(|e| format!("{}: {e}", path.display()))
}

fn run() -> Result<(), String> {
    let spec_path = std::env::args().nth(SPEC_FILE_ARG).ok_or("usage: rift-fuse SPEC.json")?;
    let text = stdfs::read_to_string(&spec_path).map_err(|e| format!("{spec_path}: {e}"))?;
    let spec = Spec::parse(&text)?;
    let io = |what: &str, e: std::io::Error| format!("{what}: {e}");

    stdfs::create_dir_all(&spec.dirs.run).map_err(|e| io("run dir", e))?;
    let scratch = spec.dirs.run.join(SCRATCH_DIR);
    let work_dir = spec.dirs.run.join(WORK_DIR);
    fresh_dir(&scratch)?;
    fresh_dir(&work_dir)?;
    let log = Log::open(&spec.dirs.run.join(LOG_FILE)).map_err(|e| io("log", e))?;
    let status = Status::new(&spec, spec.dirs.run.join(STATUS_FILE));
    status.update(|_| {});

    let s = &spec.settings;
    let cache = Cache::open(&spec.dirs.cache, s.cache_bytes, s.cache_low_water_percent).map_err(|e| e.to_string())?;
    let unsent = Unsent::load(&spec.dirs.state.join(UNSENT_DIR)).map_err(|e| e.to_string())?;
    let rules = Rules::new(&s.junk_patterns, &spec.rule_files);
    let api = Api::new(&spec);
    let mountpoint = spec.mountpoint.clone();
    let workers = s.workers;
    let mut options = vec![MountOption::FSName(fs_name(&spec.space, &spec.branch)), MountOption::Subtype(FS_TYPE.into())];
    if !spec.writable {
        options.push(MountOption::RO);
    }

    let sh = Arc::new(Shared::new(spec, api, Meta::new(), cache, rules, status, log, unsent, scratch, work_dir));
    poll::load_initial(&sh).map_err(|e| format!("could not read the branch: {e}"))?;
    save::update_writes(&sh);

    let pool = Arc::new(Pool::new(workers));
    let mut background = vec![spawn(&sh, poll::run), spawn(&sh, commit::run)];
    background.extend((0..sh.spec.settings.upload_workers).map(|_| spawn(&sh, save::run_uploader)));

    let filesystem = fs::RiftFs::new(sh.clone(), pool.clone());
    let mut session = fuser::Session::new(filesystem, &mountpoint, &options).map_err(|e| format!("mount {}: {e}", mountpoint.display()))?;
    let mut unmounter = session.unmount_callable();
    let mut signals = Signals::new([SIGTERM, SIGINT, SIGHUP]).map_err(|e| io("signals", e))?;
    let log_sh = sh.clone();
    thread::spawn(move || {
        for _ in signals.forever() {
            match unmounter.unmount() {
                Ok(()) => break,
                Err(e) => log_sh.log.line(&format!("unmount refused: {e}")),
            }
        }
    });

    let ended = Arc::new(AtomicBool::new(false));
    {
        let (sh, pool, ended, mountpoint) = (sh.clone(), pool.clone(), ended.clone(), mountpoint.clone());
        thread::spawn(move || watch_mount(&sh, &pool, &mountpoint, &ended));
    }
    sh.status.update(|s| s.state = State::Ready);
    let served = session.run();
    ended.store(true, Ordering::SeqCst);
    sh.status.update(|s| s.state = State::Stopping);

    // Closes still running finish, the upload queue drains (bounded), then one last commit of what this mount wrote.
    pool.wait_idle();
    drain(&sh);
    commit::commit_now(&sh);
    sh.stop.set();
    sh.committer.shutdown();
    sh.unsent.wake();
    for handle in background {
        let _ = handle.join();
    }
    pool.shutdown();
    let _ = stdfs::remove_dir_all(&sh.scratch);
    let _ = stdfs::remove_dir_all(&sh.work_dir);
    sh.status.update(|s| s.state = State::Stopped);
    served.map_err(|e| format!("session: {e}"))
}

// `rift umount --umount-timeout` leaves its choice in the run folder; the spec's value applies otherwise.
fn drain_limit(sh: &Shared) -> Duration {
    let asked = stdfs::read_to_string(sh.spec.dirs.run.join(UMOUNT_TIMEOUT_FILE)).ok().and_then(|t| t.trim().parse::<u64>().ok());
    Duration::from_millis(asked.unwrap_or(sh.spec.settings.umount_timeout_ms))
}

// Waits for every queued and in-flight upload (spec 004 D8). What is still unsent stays on disk, in the status and the
// log, and the next mount of the branch sends it.
fn drain(sh: &Shared) {
    let limit = drain_limit(sh);
    sh.log.line(&format!("draining {} queued write(s), up to {}s", sh.unsent.list().len(), limit.as_secs()));
    if sh.unsent.wait_drained(limit) {
        return;
    }
    for (path, _) in sh.unsent.list() {
        sh.log.line(&format!("unsent {path}: kept for the next mount"));
    }
    save::update_writes(sh);
}

// The kernel can drop a mount while its session stays open. The mount leaves the mount table, but this process is still
// blocked reading the FUSE device, so `session.run()` never returns and `rift umount` waits for a process that never
// exits. When the mount has been gone for a while and the session has not ended on its own, finish the shutdown here.
fn watch_mount(sh: &Shared, pool: &Pool, mountpoint: &Path, ended: &AtomicBool) {
    let mut gone_since: Option<Instant> = None;
    loop {
        thread::sleep(WATCH_INTERVAL);
        if ended.load(Ordering::SeqCst) {
            return;
        }
        if is_mounted(mountpoint) {
            gone_since = None;
            continue;
        }
        if gone_since.get_or_insert_with(Instant::now).elapsed() < WATCH_GRACE {
            continue;
        }
        sh.log.line("mount is gone from the system and the session did not end; finishing and exiting");
        // Same order as the normal shutdown in run(), without joining the background threads: exit ends them.
        pool.wait_idle();
        drain(sh);
        commit::commit_now(sh);
        sh.status.update(|s| s.state = State::Stopped);
        let _ = stdfs::remove_dir_all(&sh.scratch);
        let _ = stdfs::remove_dir_all(&sh.work_dir);
        std::process::exit(0);
    }
}

// True while the kernel's mount table lists `path`. If the table cannot be read, assume it is still mounted.
fn is_mounted(path: &Path) -> bool {
    let Ok(table) = stdfs::read_to_string("/proc/self/mountinfo") else {
        return true;
    };
    let wanted = path.as_os_str().as_bytes();
    table.lines().any(|line| line.split(' ').nth(4).is_some_and(|field| unescape_mount(field) == wanted))
}

// mountinfo writes space, tab, newline and backslash as \NNN octal escapes.
fn unescape_mount(field: &str) -> Vec<u8> {
    let bytes = field.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let octal = |b: u8| (b'0'..=b'7').contains(&b);
        if bytes[i] == b'\\' && i + 3 < bytes.len() && octal(bytes[i + 1]) && octal(bytes[i + 2]) && octal(bytes[i + 3]) {
            out.push((bytes[i + 1] - b'0') * 64 + (bytes[i + 2] - b'0') * 8 + (bytes[i + 3] - b'0'));
            i += 4;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    out
}

fn spawn(sh: &Arc<Shared>, job: fn(&Shared)) -> thread::JoinHandle<()> {
    let sh = sh.clone();
    thread::spawn(move || job(&sh))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_source_names_the_space_and_branch_and_is_no_path() {
        assert_eq!(fs_name("rift-code", "agent/bot/x"), "rift:rift-code/agent/bot/x");
        assert_eq!(fs_name("a b", "c,d"), "rift:a_b/c_d");
        assert!(!fs_name("s", "b").starts_with('/'));
    }
}

#[cfg(test)]
mod mount_table_tests {
    use super::*;

    #[test]
    fn unescapes_octal_sequences_in_mount_points() {
        assert_eq!(unescape_mount("/home/gaby/plain"), b"/home/gaby/plain".to_vec());
        assert_eq!(unescape_mount("/tmp/a\\040b"), b"/tmp/a b".to_vec());
        assert_eq!(unescape_mount("/tmp/tab\\011x\\134"), b"/tmp/tab\tx\\".to_vec());
        assert_eq!(unescape_mount("/tmp/odd\\04"), b"/tmp/odd\\04".to_vec());
    }

    #[test]
    fn a_missing_mount_point_is_not_mounted() {
        assert!(!is_mounted(Path::new("/nonexistent/rift-fuse-test-mount-point")));
    }
}
