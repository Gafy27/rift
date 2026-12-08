// The content merge (W1): diff3 semantics, the same bytes as `git merge-file`. Every merger of Rift text must pass
// the golden cases in packages/shared/test/merge-fixtures.

#[derive(Debug, PartialEq, Eq)]
pub enum Merged {
    Clean(Vec<u8>),
    Conflict,
}

pub fn merge3(base: &[u8], ours: &[u8], theirs: &[u8]) -> Merged {
    match diffy::merge_bytes(base, ours, theirs) {
        Ok(bytes) => Merged::Clean(bytes),
        Err(_) => Merged::Conflict,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn fixtures() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../shared/test/merge-fixtures")
    }

    #[test]
    fn every_golden_case_gives_the_same_bytes_as_git() {
        let mut checked = 0;
        let mut wrong = Vec::new();
        for case in fs::read_dir(fixtures()).unwrap() {
            let dir = case.unwrap().path();
            if !dir.is_dir() {
                continue;
            }
            let read = |name: &str| fs::read(dir.join(name)).unwrap();
            let got = merge3(&read("base"), &read("ours"), &read("theirs"));
            let want = if dir.join("conflict").exists() { Merged::Conflict } else { Merged::Clean(read("expected")) };
            if got != want {
                wrong.push(format!("{}: got {got:?}, want {want:?}", dir.file_name().unwrap().to_string_lossy()));
            }
            checked += 1;
        }
        assert!(checked >= 16, "only {checked} cases found");
        assert!(wrong.is_empty(), "cases that differ from git:\n{}", wrong.join("\n"));
    }
}
