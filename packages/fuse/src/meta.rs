use std::collections::{BTreeMap, HashMap};

// The branch as the mount sees it, in memory: ls, stat and find never touch the network (R1).
// Folders exist while a file is under them; a folder made by mkdir stays until rmdir.

pub const ROOT: u64 = 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileMeta {
    pub size: u64,
    pub md5: String,
    pub mtime: i64,
    // A scratch file (W2): never uploaded, never replaced by a poll.
    pub local: bool,
}

#[derive(Debug, Clone)]
pub enum Kind {
    Dir { children: BTreeMap<String, u64> },
    File(FileMeta),
}

#[derive(Debug, Clone)]
pub struct Node {
    pub ino: u64,
    pub parent: u64,
    pub name: String,
    pub path: String,
    pub kind: Kind,
    pub explicit: bool,
}

pub struct Meta {
    nodes: HashMap<u64, Node>,
    paths: HashMap<String, u64>,
    next: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum MetaError {
    NotFound,
    NotDir,
    IsDir,
    NotEmpty,
    Exists,
}

impl MetaError {
    pub fn errno(&self) -> i32 {
        match self {
            MetaError::NotFound => libc::ENOENT,
            MetaError::NotDir => libc::ENOTDIR,
            MetaError::IsDir => libc::EISDIR,
            MetaError::NotEmpty => libc::ENOTEMPTY,
            MetaError::Exists => libc::EEXIST,
        }
    }
}

fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

pub fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") }
}

impl Meta {
    pub fn new() -> Meta {
        let root = Node { ino: ROOT, parent: ROOT, name: String::new(), path: String::new(), kind: Kind::Dir { children: BTreeMap::new() }, explicit: true };
        Meta { nodes: HashMap::from([(ROOT, root)]), paths: HashMap::from([(String::new(), ROOT)]), next: ROOT + 1 }
    }

    pub fn get(&self, ino: u64) -> Option<&Node> {
        self.nodes.get(&ino)
    }

    pub fn by_path(&self, path: &str) -> Option<&Node> {
        self.paths.get(path).and_then(|ino| self.nodes.get(ino))
    }

    pub fn child(&self, parent: u64, name: &str) -> Option<&Node> {
        match &self.nodes.get(&parent)?.kind {
            Kind::Dir { children } => children.get(name).and_then(|ino| self.nodes.get(ino)),
            Kind::File(_) => None,
        }
    }

    pub fn children(&self, ino: u64) -> Vec<&Node> {
        match self.nodes.get(&ino).map(|n| &n.kind) {
            Some(Kind::Dir { children }) => children.values().filter_map(|i| self.nodes.get(i)).collect(),
            _ => Vec::new(),
        }
    }

    pub fn file(&self, path: &str) -> Option<&FileMeta> {
        match &self.by_path(path)?.kind {
            Kind::File(f) => Some(f),
            Kind::Dir { .. } => None,
        }
    }

    fn alloc(&mut self, parent: u64, name: &str, kind: Kind, explicit: bool) -> u64 {
        let ino = self.next;
        self.next += 1;
        let path = join(&self.nodes[&parent].path, name);
        self.paths.insert(path.clone(), ino);
        self.nodes.insert(ino, Node { ino, parent, name: name.to_string(), path, kind, explicit });
        if let Some(Node { kind: Kind::Dir { children }, .. }) = self.nodes.get_mut(&parent) {
            children.insert(name.to_string(), ino);
        }
        ino
    }

    // Makes every folder above `path`, returning the last one's inode.
    fn ensure_dirs(&mut self, dir: &str) -> Result<u64, MetaError> {
        let mut at = ROOT;
        for name in dir.split('/').filter(|s| !s.is_empty()) {
            at = match self.child(at, name) {
                Some(Node { ino, kind: Kind::Dir { .. }, .. }) => *ino,
                Some(_) => return Err(MetaError::NotDir),
                None => self.alloc(at, name, Kind::Dir { children: BTreeMap::new() }, false),
            };
        }
        Ok(at)
    }

    // Adds a file or replaces its metadata, keeping its inode. A folder at `path` is an error.
    pub fn put_file(&mut self, path: &str, file: FileMeta) -> Result<u64, MetaError> {
        let (dir, name) = split(path);
        let parent = self.ensure_dirs(dir)?;
        match self.child(parent, name).map(|n| (n.ino, matches!(n.kind, Kind::Dir { .. }))) {
            Some((_, true)) => Err(MetaError::IsDir),
            Some((ino, false)) => {
                if let Some(node) = self.nodes.get_mut(&ino) {
                    node.kind = Kind::File(file);
                }
                Ok(ino)
            }
            None => Ok(self.alloc(parent, name, Kind::File(file), false)),
        }
    }

    pub fn mkdir(&mut self, path: &str) -> Result<u64, MetaError> {
        let (dir, name) = split(path);
        let parent = self.ensure_dirs(dir)?;
        match self.child(parent, name) {
            Some(Node { kind: Kind::Dir { .. }, ino, .. }) if !self.nodes[ino].explicit && self.children(*ino).is_empty() => Err(MetaError::Exists),
            Some(_) => Err(MetaError::Exists),
            None => Ok(self.alloc(parent, name, Kind::Dir { children: BTreeMap::new() }, true)),
        }
    }

    pub fn rmdir(&mut self, path: &str) -> Result<(), MetaError> {
        let node = self.by_path(path).ok_or(MetaError::NotFound)?;
        if !matches!(node.kind, Kind::Dir { .. }) {
            return Err(MetaError::NotDir);
        }
        if !self.children(node.ino).is_empty() {
            return Err(MetaError::NotEmpty);
        }
        let (ino, parent) = (node.ino, node.parent);
        self.detach(ino, parent);
        Ok(())
    }

    // Removes a file, then the folders it leaves empty, unless a mkdir made them.
    pub fn remove_file(&mut self, path: &str) -> Result<(), MetaError> {
        let node = self.by_path(path).ok_or(MetaError::NotFound)?;
        if matches!(node.kind, Kind::Dir { .. }) {
            return Err(MetaError::IsDir);
        }
        let (ino, mut parent) = (node.ino, node.parent);
        self.detach(ino, parent);
        while parent != ROOT {
            let dir = &self.nodes[&parent];
            if dir.explicit || !self.children(parent).is_empty() {
                break;
            }
            let up = dir.parent;
            self.detach(parent, up);
            parent = up;
        }
        Ok(())
    }

    fn detach(&mut self, ino: u64, parent: u64) {
        if let Some(node) = self.nodes.remove(&ino) {
            self.paths.remove(&node.path);
            if let Some(Node { kind: Kind::Dir { children }, .. }) = self.nodes.get_mut(&parent) {
                children.remove(&node.name);
            }
        }
    }

    // Moves a file or an explicit empty folder to a path that is free, keeping the inode.
    pub fn rename_free(&mut self, from: &str, to: &str) -> Result<(), MetaError> {
        let ino = self.by_path(from).ok_or(MetaError::NotFound)?.ino;
        let (dir, name) = split(to);
        let parent = self.ensure_dirs(dir)?;
        if self.child(parent, name).is_some() {
            return Err(MetaError::Exists);
        }
        let old_parent = self.nodes[&ino].parent;
        let node = self.nodes.remove(&ino).ok_or(MetaError::NotFound)?;
        self.paths.remove(&node.path);
        if let Some(Node { kind: Kind::Dir { children }, .. }) = self.nodes.get_mut(&old_parent) {
            children.remove(&node.name);
        }
        let moved = Node { parent, name: name.to_string(), path: to.to_string(), ..node };
        self.paths.insert(to.to_string(), ino);
        self.nodes.insert(ino, moved);
        if let Some(Node { kind: Kind::Dir { children }, .. }) = self.nodes.get_mut(&parent) {
            children.insert(name.to_string(), ino);
        }
        self.prune_up(old_parent);
        Ok(())
    }

    // After a rename the kernel keeps the moved file's inode number for the new name, so the node there takes it over.
    pub fn reassign(&mut self, path: &str, ino: u64) {
        let Some(old) = self.paths.get(path).copied() else { return };
        if old == ino || self.nodes.contains_key(&ino) {
            return;
        }
        let Some(mut node) = self.nodes.remove(&old) else { return };
        node.ino = ino;
        if let Kind::Dir { children } = &node.kind {
            for child in children.values() {
                if let Some(n) = self.nodes.get_mut(child) {
                    n.parent = ino;
                }
            }
        }
        if let Some(Node { kind: Kind::Dir { children }, .. }) = self.nodes.get_mut(&node.parent) {
            children.insert(node.name.clone(), ino);
        }
        self.paths.insert(path.to_string(), ino);
        self.nodes.insert(ino, node);
    }

    fn prune_up(&mut self, mut dir: u64) {
        while dir != ROOT {
            let node = &self.nodes[&dir];
            if node.explicit || !self.children(dir).is_empty() {
                return;
            }
            let up = node.parent;
            self.detach(dir, up);
            dir = up;
        }
    }

    // Every file at or under `path`, shallow first.
    pub fn files_under(&self, path: &str) -> Vec<(String, FileMeta)> {
        let mut out = Vec::new();
        let mut stack: Vec<u64> = self.by_path(path).map(|n| n.ino).into_iter().collect();
        while let Some(ino) = stack.pop() {
            match &self.nodes[&ino].kind {
                Kind::File(f) => out.push((self.nodes[&ino].path.clone(), f.clone())),
                Kind::Dir { children } => stack.extend(children.values().copied()),
            }
        }
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    // Every non-local file with its metadata, for a relist.
    pub fn all_remote(&self) -> Vec<(String, FileMeta)> {
        self.files_under("").into_iter().filter(|(_, f)| !f.local).collect()
    }

    // Explicit folders that hold nothing and are not under another; a folder rename moves these.
    pub fn explicit_dirs_under(&self, path: &str) -> Vec<String> {
        let prefix = format!("{path}/");
        let mut dirs: Vec<String> = self.nodes.values().filter(|n| matches!(n.kind, Kind::Dir { .. }) && n.explicit && n.path.starts_with(&prefix)).map(|n| n.path.clone()).collect();
        dirs.sort();
        dirs
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(size: u64) -> FileMeta {
        FileMeta { size, md5: "m".into(), mtime: 1, local: false }
    }

    #[test]
    fn folders_follow_their_files() {
        let mut meta = Meta::new();
        meta.put_file("a/b/c.txt", file(1)).unwrap();
        assert!(meta.by_path("a/b").is_some());
        meta.remove_file("a/b/c.txt").unwrap();
        assert!(meta.by_path("a").is_none());
    }

    #[test]
    fn a_made_folder_stays_until_rmdir() {
        let mut meta = Meta::new();
        meta.mkdir("keep").unwrap();
        meta.put_file("keep/x", file(1)).unwrap();
        meta.remove_file("keep/x").unwrap();
        assert!(meta.by_path("keep").is_some());
        meta.rmdir("keep").unwrap();
        assert!(meta.by_path("keep").is_none());
    }

    #[test]
    fn rmdir_refuses_a_folder_with_files() {
        let mut meta = Meta::new();
        meta.put_file("d/x", file(1)).unwrap();
        assert_eq!(meta.rmdir("d"), Err(MetaError::NotEmpty));
    }

    #[test]
    fn a_replaced_file_keeps_its_inode() {
        let mut meta = Meta::new();
        let first = meta.put_file("f", file(1)).unwrap();
        assert_eq!(meta.put_file("f", file(2)).unwrap(), first);
        assert_eq!(meta.file("f").unwrap().size, 2);
    }

    #[test]
    fn rename_moves_a_file_and_prunes_the_old_folder() {
        let mut meta = Meta::new();
        let ino = meta.put_file("old/f", file(1)).unwrap();
        meta.rename_free("old/f", "new/g").unwrap();
        assert_eq!(meta.by_path("new/g").unwrap().ino, ino);
        assert!(meta.by_path("old").is_none());
        assert_eq!(meta.rename_free("new/g", "new/g"), Err(MetaError::Exists));
    }

    #[test]
    fn a_renamed_over_name_takes_the_moved_inode() {
        let mut meta = Meta::new();
        let moved = meta.put_file("tmp", file(1)).unwrap();
        let replaced = meta.put_file("target", file(2)).unwrap();
        meta.remove_file("tmp").unwrap();
        meta.reassign("target", moved);
        assert_eq!(meta.by_path("target").unwrap().ino, moved);
        assert!(meta.get(replaced).is_none());
        assert_eq!(meta.child(ROOT, "target").unwrap().ino, moved);
        assert_eq!(meta.get(moved).unwrap().path, "target");
    }

    #[test]
    fn a_file_cannot_sit_under_a_file() {
        let mut meta = Meta::new();
        meta.put_file("f", file(1)).unwrap();
        assert_eq!(meta.put_file("f/g", file(1)), Err(MetaError::NotDir));
    }
}
