// Rift desktop shell (P7.1). The web UI asks for things here. This side runs the `rift` CLI with --json for every
// sync, status, diff and clone, reads and writes files in a clone folder, and watches that folder. It never calls the
// Rift API, and no token reaches the UI.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use base64::Engine;
use md5::{Digest, Md5};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

/// Where clones live when a space has no folder of its own: one folder per space, named after the space.
/// Override with RIFT_DESKTOP_ROOT.
const ROOT_ENV: &str = "RIFT_DESKTOP_ROOT";
const ROOT_DIR_NAME: &str = "Rift";
/// Which folder holds each space's clone, as the user chose it. Kept in the app's data folder.
const FOLDERS_FILE: &str = "folders.json";
/// The rift binary. Override with RIFT_BIN.
const CLI_ENV: &str = "RIFT_BIN";
const CLI_DEFAULT: &str = "rift";
/// A clone's own folder for its sync state. Hidden from listings and from watch events.
const STATE_DIR: &str = ".rift";
const STATE_FILE: &str = "state.json";
const FS_EVENT: &str = "fs-changed";
/// Text larger than this opens read-only, as binary with its metadata.
const MAX_TEXT_BYTES: u64 = 4 * 1024 * 1024;
/// Images larger than this are not inlined.
const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const IMAGE_TYPES: &[(&str, &str)] = &[
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
];

// --- types the UI reads --------------------------------------------------------

/// One space, with where its clone lives on this machine.
#[derive(Serialize)]
struct SpaceCard {
    slug: String,
    role: String,
    dir: String,
    cloned: bool,
    branch: Option<String>,
}

/// What Home shows. `offline` is set when the API could not list the spaces: the clones on this computer are shown.
#[derive(Serialize)]
struct SpaceList {
    spaces: Vec<SpaceCard>,
    offline: Option<String>,
}

/// `rift status --json`.
#[derive(Serialize, Deserialize)]
struct Status {
    workspace: String,
    branch: String,
    base_commit: String,
    head_commit: Option<String>,
    online: bool,
    ahead: Vec<String>,
    behind: Vec<String>,
    conflict: Vec<String>,
}

/// One row of `rift diff --json`.
#[derive(Serialize, Deserialize)]
struct FileDiff {
    path: String,
    state: String,
    text: String,
}

/// `rift push --json`.
#[derive(Deserialize)]
struct PushResult {
    files: u64,
}

#[derive(Serialize)]
struct PushOutcome {
    status: Status,
    files: u64,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum FileView {
    Text { text: String, size: u64, modified: u64 },
    Image { data_uri: String, size: u64, modified: u64 },
    Binary { size: u64, modified: u64, md5: String },
}

#[derive(Serialize)]
struct Entry {
    name: String,
    is_dir: bool,
    size: u64,
    modified: u64,
}

/// A clone's `.rift/state.json`, as far as the app reads it.
#[derive(Deserialize)]
struct LocalState {
    workspace: String,
    branch: String,
}

#[derive(Deserialize)]
struct SpaceRow {
    slug: String,
    role: String,
}

// --- helpers ---------------------------------------------------------------------

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Same rule as the CLI's workspaceSlug: 3 to 63 characters, a-z, 0-9 and hyphens, no leading hyphen.
fn valid_slug(slug: &str) -> bool {
    (3..=63).contains(&slug.len())
        && slug
            .bytes()
            .enumerate()
            .all(|(i, b)| b.is_ascii_lowercase() || b.is_ascii_digit() || (b == b'-' && i > 0))
}

fn clone_root(app: &AppHandle) -> Result<PathBuf, String> {
    match std::env::var_os(ROOT_ENV) {
        Some(root) => Ok(PathBuf::from(root)),
        None => Ok(app.path().home_dir().map_err(err)?.join(ROOT_DIR_NAME)),
    }
}

/// The folder a space's clone is in: the one the user chose, else `root/<space>`. Exists or not.
fn space_dir_with(root: &Path, folders: &BTreeMap<String, String>, slug: &str) -> PathBuf {
    match folders.get(slug) {
        Some(dir) => PathBuf::from(dir),
        None => root.join(slug),
    }
}

fn folders_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(err)?.join(FOLDERS_FILE))
}

fn read_folders(app: &AppHandle) -> BTreeMap<String, String> {
    folders_file(app)
        .ok()
        .and_then(|file| fs::read_to_string(file).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn write_folders(app: &AppHandle, folders: &BTreeMap<String, String>) -> Result<(), String> {
    let file = folders_file(app)?;
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(err)?;
    }
    fs::write(file, serde_json::to_string_pretty(folders).map_err(err)?).map_err(err)
}

/// Where a space's clone is, whether or not it exists yet.
fn space_dir(app: &AppHandle, slug: &str) -> Result<PathBuf, String> {
    if !valid_slug(slug) {
        return Err(format!("not a space name: {slug}"));
    }
    Ok(space_dir_with(&clone_root(app)?, &read_folders(app), slug))
}

/// The clone folder of a space that has one here.
fn clone_dir(app: &AppHandle, slug: &str) -> Result<PathBuf, String> {
    let dir = space_dir(app, slug)?;
    if !dir.join(STATE_DIR).join(STATE_FILE).is_file() {
        return Err(format!("{slug} has no local clone"));
    }
    Ok(dir)
}

/// A path from the UI, as a relative path inside a clone. Absolute paths and `..` are refused.
fn relative(path: &str) -> Result<PathBuf, String> {
    let mut out = PathBuf::new();
    for part in Path::new(path).components() {
        match part {
            Component::Normal(name) => out.push(name),
            Component::CurDir => {}
            _ => return Err(format!("not a path inside the space: {path}")),
        }
    }
    Ok(out)
}

/// The object path the CLI takes: components joined with "/".
fn object_path(rel: &Path) -> String {
    rel.iter().map(|part| part.to_string_lossy()).collect::<Vec<_>>().join("/")
}

fn modified_secs(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Runs `rift` with fixed arguments in `cwd`. Returns stdout, or the error text the CLI printed.
fn rift(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let bin = std::env::var(CLI_ENV).unwrap_or_else(|_| CLI_DEFAULT.to_string());
    let out = Command::new(&bin)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("could not run {bin} ({e}). Install the rift CLI or set {CLI_ENV}."))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
    }
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Err([stderr, stdout].into_iter().find(|s| !s.is_empty()).unwrap_or_else(|| "rift failed".into()))
}

fn parse<T: DeserializeOwned>(text: &str) -> Result<T, String> {
    serde_json::from_str(text).map_err(|e| {
        format!("rift printed something the app cannot read ({e}). Is the rift CLI older than this app? Update it.")
    })
}

fn read_local_state(dir: &Path) -> Option<LocalState> {
    fs::read_to_string(dir.join(STATE_DIR).join(STATE_FILE))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
}

/// The space a clone folder belongs to, from its own state. Refuses anything that is not a clone.
fn folder_entry(dir: &Path) -> Result<String, String> {
    let state = read_local_state(dir)
        .ok_or_else(|| format!("{} is not a rift clone (no .rift/state.json)", dir.display()))?;
    if !valid_slug(&state.workspace) {
        return Err(format!("{} names a space this app cannot use: {}", dir.display(), state.workspace));
    }
    Ok(state.workspace)
}

fn status_of(dir: &Path) -> Result<Status, String> {
    parse(&rift(dir, &["status", "--json"])?)
}

/// Local edits go up as one commit. Nothing is written to a file, and a conflict stops the push.
fn push_now(dir: &Path) -> Result<PushOutcome, String> {
    let before = status_of(dir)?;
    if before.ahead.is_empty() {
        return Ok(PushOutcome { status: before, files: 0 });
    }
    if !before.conflict.is_empty() {
        return Err(format!("resolve these conflicts first: {}", before.conflict.join(", ")));
    }
    let message = format!("Desktop: {} change(s)", before.ahead.len());
    let pushed: PushResult = parse(&rift(dir, &["push", "--json", "-m", &message])?)?;
    Ok(PushOutcome { status: status_of(dir)?, files: pushed.files })
}

// --- spaces and clones -----------------------------------------------------------

fn card(dir: PathBuf, slug: String, role: String) -> SpaceCard {
    let branch = read_local_state(&dir).map(|state| state.branch);
    SpaceCard {
        dir: dir.to_string_lossy().into_owned(),
        cloned: branch.is_some(),
        branch,
        slug,
        role,
    }
}

/// The clones on this computer: the chosen folders, and each folder under the clone root with a sync state file.
fn local_clones(root: &Path, folders: &BTreeMap<String, String>) -> Vec<SpaceCard> {
    let mut slugs: BTreeSet<String> = folders.keys().cloned().collect();
    if let Ok(entries) = fs::read_dir(root) {
        slugs.extend(entries.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()));
    }
    slugs
        .into_iter()
        .filter(|slug| valid_slug(slug))
        .map(|slug| card(space_dir_with(root, folders, &slug), slug, String::new()))
        .filter(|space| space.cloned)
        .collect()
}

#[tauri::command]
async fn list_spaces(app: AppHandle) -> Result<SpaceList, String> {
    let root = clone_root(&app)?;
    let folders = read_folders(&app);
    let home = app.path().home_dir().map_err(err)?;
    match rift(&home, &["space", "list", "--json"]).and_then(|text| parse::<Vec<SpaceRow>>(&text)) {
        Ok(rows) => Ok(SpaceList {
            spaces: rows
                .into_iter()
                .filter(|row| valid_slug(&row.slug))
                .map(|row| {
                    let dir = space_dir_with(&root, &folders, &row.slug);
                    card(dir, row.slug, row.role)
                })
                .collect(),
            offline: None,
        }),
        // The API is unreachable (or the CLI is missing): the folders on disk still open.
        Err(reason) => Ok(SpaceList {
            spaces: local_clones(&root, &folders),
            offline: Some(reason),
        }),
    }
}

/// Makes an existing clone the folder for its space. The folder's own state names the space, so nothing is typed.
#[tauri::command]
async fn add_folder(app: AppHandle, dir: String) -> Result<String, String> {
    let slug = folder_entry(Path::new(&dir))?;
    let mut folders = read_folders(&app);
    folders.insert(slug.clone(), dir);
    write_folders(&app, &folders)?;
    Ok(slug)
}

#[tauri::command]
async fn clone_space(app: AppHandle, slug: String) -> Result<(), String> {
    if !valid_slug(&slug) {
        return Err(format!("not a space name: {slug}"));
    }
    let root = clone_root(&app)?;
    fs::create_dir_all(&root).map_err(err)?;
    let target = root.join(&slug).to_string_lossy().into_owned();
    rift(&root, &["clone", &slug, &target]).map(|_| ())
}

/// Pull: reads the branch and reports what changed. It writes no file.
#[tauri::command]
async fn folder_status(app: AppHandle, slug: String) -> Result<Status, String> {
    status_of(&clone_dir(&app, &slug)?)
}

/// Push: sends local edits as one commit. It writes no file.
#[tauri::command]
async fn push_changes(app: AppHandle, slug: String) -> Result<PushOutcome, String> {
    push_now(&clone_dir(&app, &slug)?)
}

/// Sync: `rift sync --once`, which pulls and then pushes.
#[tauri::command]
async fn sync_changes(app: AppHandle, slug: String) -> Result<Status, String> {
    let dir = clone_dir(&app, &slug)?;
    rift(&dir, &["sync", "--once", "--json"])?;
    status_of(&dir)
}

#[tauri::command]
async fn file_diffs(app: AppHandle, slug: String, path: String) -> Result<Vec<FileDiff>, String> {
    let dir = clone_dir(&app, &slug)?;
    let arg = object_path(&relative(&path)?);
    if arg.is_empty() || arg.starts_with('-') {
        return Err(format!("not a file path: {path}"));
    }
    parse(&rift(&dir, &["diff", "--json", &arg])?)
}

// --- folders and files ----------------------------------------------------------

#[tauri::command]
async fn list_dir(app: AppHandle, slug: String, path: String) -> Result<Vec<Entry>, String> {
    let dir = clone_dir(&app, &slug)?.join(relative(&path)?);
    let mut entries = Vec::new();
    for item in fs::read_dir(&dir).map_err(err)? {
        let item = item.map_err(err)?;
        let name = item.file_name().to_string_lossy().into_owned();
        if name == STATE_DIR {
            continue;
        }
        let meta = item.metadata().map_err(err)?;
        entries.push(Entry { name, is_dir: meta.is_dir(), size: meta.len(), modified: modified_secs(&meta) });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(entries)
}

#[tauri::command]
async fn read_file(app: AppHandle, slug: String, path: String) -> Result<FileView, String> {
    let file = clone_dir(&app, &slug)?.join(relative(&path)?);
    let meta = fs::metadata(&file).map_err(err)?;
    if !meta.is_file() {
        return Err(format!("{path} is not a file"));
    }
    let (size, modified) = (meta.len(), modified_secs(&meta));

    let ext = file.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if let Some((_, mime)) = IMAGE_TYPES.iter().find(|(known, _)| *known == ext) {
        if size <= MAX_IMAGE_BYTES {
            let bytes = fs::read(&file).map_err(err)?;
            let data_uri = format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes));
            return Ok(FileView::Image { data_uri, size, modified });
        }
    }
    // Text is valid UTF-8 without NUL bytes. Anything else, or anything too big, is read-only binary.
    if size <= MAX_TEXT_BYTES {
        if let Ok(text) = fs::read_to_string(&file) {
            if !text.contains('\0') {
                return Ok(FileView::Text { text, size, modified });
            }
        }
    }
    let md5 = format!("{:x}", Md5::digest(fs::read(&file).map_err(err)?));
    Ok(FileView::Binary { size, modified, md5 })
}

/// Writes a text file. `expected_modified` is the modified time the editor read: if the file changed on disk since,
/// the write is refused, so an open editor cannot overwrite a sync's change. Returns the new modified time.
#[tauri::command]
async fn write_file(
    app: AppHandle,
    slug: String,
    path: String,
    text: String,
    expected_modified: Option<u64>,
) -> Result<u64, String> {
    let file = clone_dir(&app, &slug)?.join(relative(&path)?);
    if file.is_dir() {
        return Err(format!("{path} is a folder"));
    }
    if let Some(seen) = expected_modified {
        let now = fs::metadata(&file).map(|m| modified_secs(&m)).unwrap_or(0);
        if now != seen {
            return Err(format!(
                "{path} changed on disk after it was opened, so nothing was saved. Close the tab and open it again to see the new version."
            ));
        }
    }
    fs::write(&file, text).map_err(err)?;
    Ok(modified_secs(&fs::metadata(&file).map_err(err)?))
}

// --- folder watch ---------------------------------------------------------------

/// The watcher for the folder on screen. Opening another space replaces it.
#[derive(Default)]
struct Watching(Mutex<Option<RecommendedWatcher>>);

#[tauri::command]
async fn watch_space(app: AppHandle, watching: State<'_, Watching>, slug: String) -> Result<(), String> {
    let dir = clone_dir(&app, &slug)?;
    let handle = app.clone();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if let Ok(event) = event {
            let outside_state = event.paths.iter().any(|p| !p.components().any(|c| c.as_os_str() == STATE_DIR));
            if outside_state {
                let _ = handle.emit(FS_EVENT, slug.clone());
            }
        }
    })
    .map_err(err)?;
    watcher.watch(&dir, RecursiveMode::Recursive).map_err(err)?;
    *watching.0.lock().map_err(err)? = Some(watcher);
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Watching::default())
        .invoke_handler(tauri::generate_handler![
            list_spaces,
            add_folder,
            clone_space,
            folder_status,
            push_changes,
            sync_changes,
            file_diffs,
            list_dir,
            read_file,
            write_file,
            watch_space,
        ])
        .run(tauri::generate_context!())
        .expect("error while running the Rift desktop app");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rift-desktop-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn write_clone(dir: &Path, workspace: &str, branch: &str) {
        fs::create_dir_all(dir.join(STATE_DIR)).unwrap();
        fs::write(
            dir.join(STATE_DIR).join(STATE_FILE),
            format!(r#"{{"workspace":"{workspace}","branch":"{branch}"}}"#),
        )
        .unwrap();
    }

    #[test]
    fn space_names_follow_the_cli_rule() {
        assert!(valid_slug("instinct"));
        assert!(valid_slug("rift-acc-a"));
        assert!(!valid_slug("ab"));
        assert!(!valid_slug("-abc"));
        assert!(!valid_slug("Abc"));
        assert!(!valid_slug("../etc"));
        assert!(!valid_slug("a/b/c"));
    }

    #[test]
    fn paths_stay_inside_the_clone() {
        assert_eq!(relative("a/b.txt").unwrap(), PathBuf::from("a/b.txt"));
        assert_eq!(relative("./a").unwrap(), PathBuf::from("a"));
        assert!(relative("../x").is_err());
        assert!(relative("/etc/passwd").is_err());
        assert_eq!(object_path(&relative("docs/x.md").unwrap()), "docs/x.md");
    }

    #[test]
    fn a_chosen_folder_wins_over_the_clone_root() {
        let root = PathBuf::from("/home/x/Rift");
        let mut folders = BTreeMap::new();
        folders.insert("rift-code".to_string(), "/home/x/code/rift".to_string());
        assert_eq!(space_dir_with(&root, &folders, "rift-code"), PathBuf::from("/home/x/code/rift"));
        assert_eq!(space_dir_with(&root, &folders, "instinct"), PathBuf::from("/home/x/Rift/instinct"));
    }

    #[test]
    fn a_folder_is_accepted_only_when_its_state_names_a_space() {
        let dir = temp_dir("entry");
        write_clone(&dir, "rift-code", "instinct");
        assert_eq!(folder_entry(&dir).unwrap(), "rift-code");

        let not_a_clone = temp_dir("not-a-clone");
        fs::create_dir_all(&not_a_clone).unwrap();
        assert!(folder_entry(&not_a_clone).is_err());

        let bad = temp_dir("bad-name");
        write_clone(&bad, "Bad Name", "main");
        assert!(folder_entry(&bad).is_err());

        for d in [&dir, &not_a_clone, &bad] {
            let _ = fs::remove_dir_all(d);
        }
    }

    #[test]
    fn local_clones_include_chosen_folders_and_clones_under_the_root() {
        let root = temp_dir("root");
        write_clone(&root.join("instinct"), "instinct", "main");
        fs::create_dir_all(root.join("notes")).unwrap(); // a folder that is not a clone
        fs::create_dir_all(root.join("Bad Name").join(STATE_DIR)).unwrap();
        let chosen = temp_dir("chosen");
        write_clone(&chosen, "rift-code", "instinct");

        let mut folders = BTreeMap::new();
        folders.insert("rift-code".to_string(), chosen.to_string_lossy().into_owned());

        let cards = local_clones(&root, &folders);
        let slugs: Vec<&str> = cards.iter().map(|c| c.slug.as_str()).collect();
        assert_eq!(slugs, vec!["instinct", "rift-code"]);
        assert_eq!(cards[1].dir, chosen.to_string_lossy());
        assert_eq!(cards[1].branch.as_deref(), Some("instinct"));

        for d in [&root, &chosen] {
            let _ = fs::remove_dir_all(d);
        }
    }

    #[test]
    fn status_from_the_cli_parses_with_and_without_a_head() {
        let online = r#"{"workspace":"ws","branch":"main","base_commit":"c1","head_commit":"c2","online":true,"ahead":["a.txt"],"behind":["b.txt"],"conflict":[]}"#;
        let s: Status = parse(online).unwrap();
        assert_eq!(s.ahead, vec!["a.txt"]);
        assert_eq!(s.head_commit.as_deref(), Some("c2"));

        let offline = r#"{"workspace":"ws","branch":"main","base_commit":"c1","head_commit":null,"online":false,"ahead":[],"behind":[],"conflict":[]}"#;
        let s: Status = parse(offline).unwrap();
        assert!(s.head_commit.is_none() && !s.online);
    }

    #[test]
    fn diff_rows_from_the_cli_parse() {
        let rows: Vec<FileDiff> =
            parse(r#"[{"path":"a.txt","state":"ahead","text":"--- a/a.txt\n+++ b/a.txt\n"}]"#).unwrap();
        assert_eq!(rows[0].state, "ahead");
        assert!(parse::<Vec<FileDiff>>("not json").is_err());
    }
}
