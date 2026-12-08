use ignore::gitignore::{Gitignore, GitignoreBuilder};
use ignore::Match;
use std::collections::BTreeMap;
use std::path::Path;

// What stays local (W2): editor junk, then the branch's rule files. One matcher per folder, last match wins down the
// tree, as in packages/cli/src/ignore.ts. The rule file names come from the spec.

pub struct Rules {
    junk: Gitignore,
    rule_files: Vec<String>,
    dirs: BTreeMap<String, Gitignore>,
}

fn matcher(text: &str) -> Option<Gitignore> {
    let mut builder = GitignoreBuilder::new("");
    for line in text.lines() {
        builder.add_line(None, line).ok()?;
    }
    builder.build().ok()
}

impl Rules {
    pub fn new(junk_patterns: &[String], rule_files: &[String]) -> Rules {
        let junk = matcher(&junk_patterns.join("\n")).unwrap_or_else(Gitignore::empty);
        Rules { junk, rule_files: rule_files.to_vec(), dirs: BTreeMap::new() }
    }

    pub fn is_rule_file(&self, path: &str) -> bool {
        let name = path.rsplit('/').next().unwrap_or(path);
        self.rule_files.iter().any(|f| f == name)
    }

    // Sets or drops the rules of one folder. The first rule file in a folder wins, so the caller passes that file's text.
    pub fn set_dir(&mut self, dir: &str, text: Option<&str>) {
        match text.and_then(matcher) {
            Some(m) => self.dirs.insert(dir.to_string(), m),
            None => self.dirs.remove(dir),
        };
    }

    // True when the path, or a folder above it, is local. A rule file is never hidden by the rules of its own folder.
    pub fn is_local(&self, path: &str, is_dir: bool) -> bool {
        let parts: Vec<&str> = path.split('/').collect();
        (0..parts.len()).any(|i| {
            let entry = parts[..=i].join("/");
            let entry_is_dir = i + 1 < parts.len() || is_dir;
            if !entry_is_dir && self.is_rule_file(&entry) {
                return false;
            }
            self.junk_matches(&entry, entry_is_dir) || self.dir_rules_match(&entry, entry_is_dir)
        })
    }

    fn junk_matches(&self, entry: &str, is_dir: bool) -> bool {
        matches!(self.junk.matched(Path::new(entry), is_dir), Match::Ignore(_))
    }

    fn dir_rules_match(&self, entry: &str, is_dir: bool) -> bool {
        let mut ignored = false;
        for (dir, rules) in &self.dirs {
            let relative = if dir.is_empty() {
                entry
            } else {
                match entry.strip_prefix(dir.as_str()).and_then(|rest| rest.strip_prefix('/')) {
                    Some(rest) => rest,
                    None => continue,
                }
            };
            match rules.matched(Path::new(relative), is_dir) {
                Match::Ignore(_) => ignored = true,
                Match::Whitelist(_) => ignored = false,
                Match::None => {}
            }
        }
        ignored
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules() -> Rules {
        let junk: Vec<String> = ["*.swp", "*~", ".#*", "\\#*#", "4913", ".DS_Store", "._*", ".~lock.*#"].iter().map(|s| s.to_string()).collect();
        Rules::new(&junk, &[".riftignore".to_string(), ".gitignore".to_string()])
    }

    #[test]
    fn editor_junk_is_local_at_any_depth() {
        let r = rules();
        for path in [".a.txt.swp", "a/b/c.txt~", "4913", "dir/.#lock", "x/#draft#", ".DS_Store", "d/._res", ".~lock.sheet.ods#"] {
            assert!(r.is_local(path, false), "{path}");
        }
        for path in ["a.txt", "notes~keep.txt", "49130", "swp"] {
            assert!(!r.is_local(path, false), "{path}");
        }
    }

    #[test]
    fn a_rule_file_hides_matching_paths_below_its_folder_only() {
        let mut r = rules();
        r.set_dir("app", Some("*.log\nbuild/\n"));
        assert!(r.is_local("app/run.log", false));
        assert!(r.is_local("app/build/out.o", false));
        assert!(!r.is_local("other/run.log", false));
    }

    #[test]
    fn a_deeper_rule_file_can_unhide() {
        let mut r = rules();
        r.set_dir("", Some("*.log\n"));
        r.set_dir("keep", Some("!*.log\n"));
        assert!(r.is_local("a.log", false));
        assert!(!r.is_local("keep/a.log", false));
    }

    #[test]
    fn a_rule_file_is_not_hidden_by_its_own_rules() {
        let mut r = rules();
        r.set_dir("", Some(".*\n"));
        assert!(!r.is_local(".riftignore", false));
        assert!(r.is_local(".hidden", false));
    }
}
