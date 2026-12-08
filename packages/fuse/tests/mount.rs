mod support;

use serde_json::json;
use std::fs;
use support::{mount, start, wait};

fn text(server: &support::Shared, path: &str) -> Option<String> {
    server.lock().unwrap().files.get(path).map(|b| String::from_utf8_lossy(b).to_string())
}

#[test]
fn lists_reads_and_makes_no_calls_for_ls() {
    let (server, api) = start(&[("a.txt", "hello\n"), ("dir/b.txt", "bee\n")]);
    let m = mount(&api, |_| {});
    let before = server.lock().unwrap().calls.len();
    let names: Vec<_> = fs::read_dir(&m.dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
    assert_eq!(names.len(), 2);
    assert_eq!(fs::read_to_string(m.path("dir/b.txt")).unwrap(), "bee\n");
    assert_eq!(fs::metadata(m.path("a.txt")).unwrap().len(), 6);
    let calls = server.lock().unwrap().calls[before..].to_vec();
    assert!(calls.iter().all(|c| !c.contains("tree")), "ls and stat must not list again: {calls:?}");
    m.unmount();
}

#[test]
fn create_edit_append_truncate_mkdir_rename_delete_reach_the_server() {
    let (server, api) = start(&[("keep.txt", "one\n")]);
    let m = mount(&api, |_| {});

    fs::write(m.path("new.txt"), "fresh\n").unwrap();
    assert_eq!(text(&server, "new.txt").as_deref(), Some("fresh\n"));

    let mut f = fs::OpenOptions::new().append(true).open(m.path("keep.txt")).unwrap();
    std::io::Write::write_all(&mut f, b"two\n").unwrap();
    drop(f);
    assert_eq!(text(&server, "keep.txt").as_deref(), Some("one\ntwo\n"));

    fs::OpenOptions::new().write(true).open(m.path("keep.txt")).unwrap().set_len(3).unwrap();
    assert_eq!(text(&server, "keep.txt").as_deref(), Some("one"));

    fs::create_dir_all(m.path("a/b")).unwrap();
    fs::write(m.path("a/b/c"), "x\n").unwrap();
    assert_eq!(text(&server, "a/b/c").as_deref(), Some("x\n"));

    fs::rename(m.path("new.txt"), m.path("moved.txt")).unwrap();
    assert_eq!(text(&server, "moved.txt").as_deref(), Some("fresh\n"));
    assert_eq!(text(&server, "new.txt"), None);

    fs::remove_file(m.path("moved.txt")).unwrap();
    assert_eq!(text(&server, "moved.txt"), None);
    assert!(!m.path("moved.txt").exists());
    m.unmount();
}

#[test]
fn editor_junk_never_reaches_the_server() {
    let (server, api) = start(&[("doc.txt", "text\n")]);
    let m = mount(&api, |_| {});
    for junk in [".doc.txt.swp", "doc.txt~", "4913", ".#doc.txt", "#doc.txt#"] {
        fs::write(m.path(junk), "scratch").unwrap();
        assert_eq!(fs::read_to_string(m.path(junk)).unwrap(), "scratch");
    }
    let paths: Vec<_> = server.lock().unwrap().files.keys().cloned().collect();
    assert_eq!(paths, vec!["doc.txt".to_string()]);
    m.unmount();
}

#[test]
fn sed_style_atomic_save_merges_when_the_server_copy_changed() {
    let base = "1\n2\n3\n4\n5\n6\n7\n8\n";
    let (server, api) = start(&[("f.txt", base)]);
    let m = mount(&api, |_| {});
    let mut f = fs::OpenOptions::new().read(true).write(true).open(m.path("f.txt")).unwrap();
    std::io::Read::read_to_string(&mut f, &mut String::new()).unwrap();
    server.lock().unwrap().files.insert("f.txt".into(), "1\n2\n3\n4\n5\n6\n7\nTHEIRS\n".into());
    drop(f);
    // sed -i: write a temp file, then rename it over the target
    fs::write(m.path("sedtmp"), "OURS\n2\n3\n4\n5\n6\n7\n8\n").unwrap();
    wait(|| text(&server, "sedtmp").is_some(), "temp upload");
    // The mount's tree still holds the old md5 until a poll, so the rename saves against it and must merge.
    fs::rename(m.path("sedtmp"), m.path("f.txt")).unwrap();
    assert_eq!(text(&server, "f.txt").as_deref(), Some("OURS\n2\n3\n4\n5\n6\n7\nTHEIRS\n"));
    assert_eq!(text(&server, "sedtmp"), None);
    m.unmount();
}

#[test]
fn overlapping_edits_go_to_a_conflict_copy_and_the_original_keeps_theirs() {
    let (server, api) = start(&[("f.txt", "a\nb\nc\n")]);
    let m = mount(&api, |s| s["principal"] = "bot".into());
    let mut f = fs::OpenOptions::new().write(true).open(m.path("f.txt")).unwrap();
    server.lock().unwrap().files.insert("f.txt".into(), "a\nTHEIRS\nc\n".into());
    std::io::Write::write_all(&mut f, b"a\nOURS\nc\n").unwrap();
    drop(f);
    let copy = server.lock().unwrap().files.keys().find(|k| k.contains("(conflict")).cloned().expect("a conflict copy");
    assert!(copy.starts_with("f (conflict ") && copy.ends_with(" bot).txt"), "{copy}");
    assert_eq!(text(&server, &copy).as_deref(), Some("a\nOURS\nc\n"));
    assert_eq!(text(&server, "f.txt").as_deref(), Some("a\nTHEIRS\nc\n"));
    wait(|| m.status().is_some_and(|s| s["conflicts"].as_array().is_some_and(|c| c.len() == 1)), "conflict in status");
    m.unmount();
}

#[test]
fn a_file_deleted_on_the_server_while_open_comes_back() {
    let (server, api) = start(&[("f.txt", "old\n")]);
    let m = mount(&api, |_| {});
    let mut f = fs::OpenOptions::new().write(true).open(m.path("f.txt")).unwrap();
    server.lock().unwrap().files.remove("f.txt");
    std::io::Write::write_all(&mut f, b"mine\n").unwrap();
    drop(f);
    assert_eq!(text(&server, "f.txt").as_deref(), Some("mine\n"));
    m.unmount();
}

#[test]
fn a_save_while_the_network_is_down_is_kept_and_sent_later() {
    let (server, api) = start(&[]);
    let m = mount(&api, |_| {});
    server.lock().unwrap().offline = true;
    fs::write(m.path("late.txt"), "kept\n").unwrap();
    assert_eq!(fs::read_to_string(m.path("late.txt")).unwrap(), "kept\n");
    wait(|| m.status().is_some_and(|s| s["unsent"].as_array().is_some_and(|u| u.len() == 1)), "unsent in status");
    server.lock().unwrap().offline = false;
    wait(|| text(&server, "late.txt").is_some(), "retry");
    assert_eq!(text(&server, "late.txt").as_deref(), Some("kept\n"));
    wait(|| m.status().is_some_and(|s| s["unsent"].as_array().is_some_and(|u| u.is_empty())), "unsent cleared");
    m.unmount();
}

#[test]
fn twenty_quick_saves_make_one_commit_naming_only_our_paths() {
    let (server, api) = start(&[]);
    let m = mount(&api, |_| {});
    for n in 0..20 {
        fs::write(m.path(&format!("f{n}.txt")), format!("{n}\n")).unwrap();
    }
    wait(|| !server.lock().unwrap().commits.is_empty(), "the commit");
    std::thread::sleep(std::time::Duration::from_millis(900));
    let s = server.lock().unwrap();
    assert_eq!(s.commits.len(), 1);
    assert_eq!(s.commits[0]["expect"].as_array().unwrap().len(), 20);
    assert_eq!(s.commits[0]["message"], "rift mount: 20 change(s)");
    drop(s);
    m.unmount();
}

#[test]
fn a_foreign_staged_file_blocks_the_commit_and_is_named() {
    let (server, api) = start(&[]);
    server.lock().unwrap().foreign.push("someone-else.txt".into());
    let m = mount(&api, |_| {});
    fs::write(m.path("mine.txt"), "x\n").unwrap();
    wait(|| m.status().is_some_and(|s| s["foreign_staged"] == json!(["someone-else.txt"])), "foreign path in status");
    assert!(server.lock().unwrap().commits.is_empty());
    m.unmount();
}

#[test]
fn a_read_only_mount_refuses_writes() {
    let (_server, api) = start(&[("a.txt", "x\n")]);
    let m = mount(&api, |s| {
        s["writable"] = false.into();
        s["read_only_reason"] = "role read cannot write".into();
    });
    assert!(fs::write(m.path("b.txt"), "y").is_err());
    assert_eq!(fs::read_to_string(m.path("a.txt")).unwrap(), "x\n");
    m.unmount();
}

#[test]
fn a_wrong_server_checksum_does_not_make_the_file_unreadable() {
    let (_server, api) = start(&[("a.txt", "right\n")]);
    let m = mount(&api, |_| {});
    assert_eq!(fs::read_to_string(m.path("a.txt")).unwrap(), "right\n");
    m.unmount();
    // The server now claims a checksum that the bytes do not have.
    let (server, api) = start(&[("b.txt", "bytes\n")]);
    server.lock().unwrap().lie_about.push("b.txt".into());
    let m = mount(&api, |_| {});
    assert_eq!(fs::read_to_string(m.path("b.txt")).unwrap(), "bytes\n");
    m.unmount();
}

#[test]
fn a_server_without_changes_since_does_not_turn_the_mount_read_only() {
    let (server, api) = start(&[("a.txt", "x\n")]);
    server.lock().unwrap().no_changes_since = true;
    let m = mount(&api, |_| {});
    std::thread::sleep(std::time::Duration::from_millis(800));
    assert!(m.status().unwrap()["read_only_reason"].is_null());
    fs::write(m.path("b.txt"), "y\n").unwrap();
    assert_eq!(text(&server, "b.txt").as_deref(), Some("y\n"));
    m.unmount();
}

#[test]
fn an_atomic_save_that_renames_before_closing_lands_on_the_target() {
    let (server, api) = start(&[("note.txt", "old\n")]);
    let m = mount(&api, |_| {});
    // GNOME's save: create a temp, write it, rename it over the target while it is still open, then close.
    let mut temp = fs::File::create(m.path(".goutputstream-ABC123")).unwrap();
    std::io::Write::write_all(&mut temp, b"new\n").unwrap();
    fs::rename(m.path(".goutputstream-ABC123"), m.path("note.txt")).unwrap();
    drop(temp);
    wait(|| text(&server, "note.txt").as_deref() == Some("new\n"), "the saved target");
    let names: Vec<_> = server.lock().unwrap().files.keys().cloned().collect();
    assert_eq!(names, vec!["note.txt".to_string()], "the temp name never reaches the server");
    assert_eq!(fs::read_to_string(m.path("note.txt")).unwrap(), "new\n");
    m.unmount();
}

#[test]
fn an_atomic_save_that_renames_before_closing_merges_with_a_changed_server_copy() {
    let (server, api) = start(&[("f.txt", "1\n2\n3\n4\n5\n6\n7\n8\n")]);
    let m = mount(&api, |_| {});
    // The editor read the file first, so its old version is cached as the merge base.
    assert_eq!(fs::read_to_string(m.path("f.txt")).unwrap().len(), 16);
    let mut temp = fs::File::create(m.path(".goutputstream-XYZ")).unwrap();
    std::io::Write::write_all(&mut temp, b"OURS\n2\n3\n4\n5\n6\n7\n8\n").unwrap();
    server.lock().unwrap().files.insert("f.txt".into(), "1\n2\n3\n4\n5\n6\n7\nTHEIRS\n".into());
    fs::rename(m.path(".goutputstream-XYZ"), m.path("f.txt")).unwrap();
    drop(temp);
    wait(|| text(&server, "f.txt").as_deref() == Some("OURS\n2\n3\n4\n5\n6\n7\nTHEIRS\n"), "the merge");
    m.unmount();
}

#[test]
fn a_server_without_the_commit_check_gets_no_autocommit() {
    let (server, api) = start(&[]);
    server.lock().unwrap().no_changes_since = true;
    let m = mount(&api, |_| {});
    fs::write(m.path("a.txt"), "x\n").unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1200));
    assert!(server.lock().unwrap().commits.is_empty(), "must not commit without the server-side check");
    wait(|| m.status().is_some_and(|s| s["autocommit_note"].is_string()), "the note in status");
    m.unmount();
}

fn links(server: &support::Shared) -> usize {
    server.lock().unwrap().calls.iter().filter(|c| c.contains("link-batch")).count()
}

#[test]
fn a_shell_redirect_into_a_new_file_uploads_once_with_the_bytes() {
    let (server, api) = start(&[]);
    let m = mount(&api, |_| {});
    let status = std::process::Command::new("sh").arg("-c").arg(format!("echo hello > '{}'", m.path("new.txt").display())).status().unwrap();
    assert!(status.success());
    wait(|| text(&server, "new.txt").is_some(), "the upload");
    std::thread::sleep(std::time::Duration::from_millis(500));
    assert_eq!(text(&server, "new.txt").as_deref(), Some("hello\n"));
    assert_eq!(links(&server), 1, "an empty file must not be uploaded first");
    m.unmount();
}

#[test]
fn overwriting_an_existing_file_uploads_once() {
    let (server, api) = start(&[("f.txt", "old old old\n")]);
    let m = mount(&api, |_| {});
    let status = std::process::Command::new("sh").arg("-c").arg(format!("echo new > '{}'", m.path("f.txt").display())).status().unwrap();
    assert!(status.success());
    wait(|| text(&server, "f.txt").as_deref() == Some("new\n"), "the upload");
    std::thread::sleep(std::time::Duration::from_millis(500));
    assert_eq!(links(&server), 1, "no empty save before the real one");
    m.unmount();
}

#[test]
fn touch_still_makes_an_empty_file_on_the_server() {
    let (server, api) = start(&[]);
    let m = mount(&api, |_| {});
    fs::File::create(m.path("empty.txt")).unwrap();
    wait(|| text(&server, "empty.txt").is_some(), "the empty file");
    assert_eq!(text(&server, "empty.txt").as_deref(), Some(""));
    m.unmount();
}

fn mtime_secs(path: &std::path::Path) -> u64 {
    fs::metadata(path).unwrap().modified().unwrap().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()
}

#[test]
fn the_modified_time_does_not_change_when_a_save_finishes() {
    // An editor records the file's time right after its save. If the time moves when the upload ends, it warns
    // "the file changed on disk".
    let (server, api) = start(&[("doc.txt", "old\n")]);
    let m = mount(&api, |_| {});
    let mut temp = fs::File::create(m.path(".goutputstream-T1")).unwrap();
    std::io::Write::write_all(&mut temp, b"new\n").unwrap();
    fs::rename(m.path(".goutputstream-T1"), m.path("doc.txt")).unwrap();
    let (before, size_before) = (mtime_secs(&m.path("doc.txt")), fs::metadata(m.path("doc.txt")).unwrap().len());
    std::thread::sleep(std::time::Duration::from_millis(1200));
    drop(temp);
    wait(|| text(&server, "doc.txt").as_deref() == Some("new\n"), "the save");
    assert_eq!(mtime_secs(&m.path("doc.txt")), before);
    assert_eq!(fs::metadata(m.path("doc.txt")).unwrap().len(), size_before);
    m.unmount();
}

#[test]
fn a_plain_overwrite_keeps_one_modified_time_after_the_upload() {
    let (server, api) = start(&[("doc.txt", "old\n")]);
    let m = mount(&api, |_| {});
    let mut f = fs::OpenOptions::new().write(true).truncate(true).open(m.path("doc.txt")).unwrap();
    std::io::Write::write_all(&mut f, b"fresh\n").unwrap();
    let before = mtime_secs(&m.path("doc.txt"));
    std::thread::sleep(std::time::Duration::from_millis(1200));
    drop(f);
    wait(|| text(&server, "doc.txt").as_deref() == Some("fresh\n"), "the save");
    assert_eq!(mtime_secs(&m.path("doc.txt")), before);
    m.unmount();
}
