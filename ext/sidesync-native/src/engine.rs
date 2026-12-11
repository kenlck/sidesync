//! Folder comparison and sync, independent of the UI.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

use globset::{Glob, GlobSet, GlobSetBuilder};
use serde::{Deserialize, Serialize};

/// Timestamps closer than this are equal (FAT stores 2 s steps).
const MTIME_TOLERANCE_MS: i64 = 2000;

#[derive(Debug, Default)]
pub struct Progress {
    pub items: AtomicU64,
    pub total_items: AtomicU64,
    pub bytes: AtomicU64,
    pub total_bytes: AtomicU64,
    pub cancelled: AtomicBool,
}

impl Progress {
    fn check(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::Relaxed) {
            Err("Cancelled".into())
        } else {
            Ok(())
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    Same,
    LeftOnly,
    RightOnly,
    LeftNewer,
    RightNewer,
    /// Contents differ and the timestamps do not say which side is newer.
    Different,
    /// A file on one side and a folder on the other.
    Conflict,
    /// A folder on both sides with differences inside.
    Mixed,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Meta {
    pub size: u64,
    #[serde(rename = "mtimeMs")]
    pub mtime_ms: i64,
    pub dir: bool,
    /// When the file's contents or attributes last changed (the inode change time), where the platform has
    /// one: it moves even when a write puts the modified time back.
    #[serde(skip)]
    changed_ns: i128,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub same: u64,
    pub left_only: u64,
    pub right_only: u64,
    pub left_newer: u64,
    pub right_newer: u64,
    pub different: u64,
    pub conflict: u64,
}

impl Counts {
    fn add(&mut self, other: &Counts) {
        self.same += other.same;
        self.left_only += other.left_only;
        self.right_only += other.right_only;
        self.left_newer += other.left_newer;
        self.right_newer += other.right_newer;
        self.different += other.different;
        self.conflict += other.conflict;
    }

    fn bump(&mut self, status: Status) {
        match status {
            Status::Same => self.same += 1,
            Status::LeftOnly => self.left_only += 1,
            Status::RightOnly => self.right_only += 1,
            Status::LeftNewer => self.left_newer += 1,
            Status::RightNewer => self.right_newer += 1,
            Status::Different => self.different += 1,
            Status::Conflict => self.conflict += 1,
            Status::Mixed => {}
        }
    }

    pub fn differences(&self) -> u64 {
        self.left_only + self.right_only + self.left_newer + self.right_newer + self.different + self.conflict
    }
}

#[derive(Debug, Clone)]
pub struct Node {
    pub name: String,
    /// Path below the compared folders, with `/` separators; empty for the root.
    pub rel: String,
    pub left: Option<Meta>,
    pub right: Option<Meta>,
    pub status: Status,
    /// Counts of the files at and below this node, and of the folders on one side only that hold none.
    pub counts: Counts,
    pub children: Vec<usize>,
}

impl Node {
    pub fn is_dir(&self) -> bool {
        self.left.or(self.right).is_some_and(|m| m.dir) && self.status != Status::Conflict
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareOptions {
    #[serde(default)]
    pub excludes: Vec<String>,
    /// Compare file contents where sizes match, instead of trusting timestamps.
    #[serde(default)]
    pub by_content: bool,
}

#[derive(Debug)]
pub struct Comparison {
    pub left: PathBuf,
    pub right: PathBuf,
    pub nodes: Vec<Node>,
    /// Symbolic links and special files, which are not compared.
    pub skipped: u64,
}

fn rel_path(base: &Path, rel: &str) -> PathBuf {
    let mut path = base.to_path_buf();
    for part in rel.split('/').filter(|p| !p.is_empty()) {
        path.push(part);
    }
    path
}

fn build_excludes(patterns: &[String]) -> Result<GlobSet, String> {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns.iter().map(|p| p.trim()).filter(|p| !p.is_empty()) {
        builder.add(Glob::new(pattern).map_err(|e| format!("Bad exclude pattern \"{pattern}\": {}", e.kind()))?);
    }
    builder.build().map_err(|e| e.to_string())
}

fn meta_of(md: &fs::Metadata) -> Meta {
    let mtime_ms = md
        .modified()
        .ok()
        .map(|t| match t.duration_since(UNIX_EPOCH) {
            Ok(d) => d.as_millis() as i64,
            Err(e) => -(e.duration().as_millis() as i64),
        })
        .unwrap_or(0);
    #[cfg(unix)]
    let changed_ns = {
        use std::os::unix::fs::MetadataExt;
        i128::from(md.ctime()) * 1_000_000_000 + i128::from(md.ctime_nsec())
    };
    #[cfg(not(unix))]
    let changed_ns = 0;
    Meta { size: if md.is_dir() { 0 } else { md.len() }, mtime_ms, dir: md.is_dir(), changed_ns }
}

/// The entries of a folder by name; `None` for a folder that does not exist.
fn read_side(dir: &Path, skipped: &mut u64) -> Result<Vec<(String, Meta)>, String> {
    let mut entries = Vec::new();
    let reader = match fs::read_dir(dir) {
        Ok(reader) => reader,
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    };
    for entry in reader {
        let entry = entry.map_err(|e| format!("{}: {e}", dir.display()))?;
        let Ok(md) = fs::symlink_metadata(entry.path()) else { continue };
        if !md.is_dir() && !md.is_file() {
            *skipped += 1;
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            *skipped += 1;
            continue;
        };
        entries.push((name, meta_of(&md)));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(entries)
}

fn same_content(a: &Path, b: &Path, progress: &Progress) -> io::Result<bool> {
    let (mut fa, mut fb) = (File::open(a)?, File::open(b)?);
    let (mut ba, mut bb) = (vec![0u8; 1 << 16], vec![0u8; 1 << 16]);
    loop {
        if progress.cancelled.load(Ordering::Relaxed) {
            return Err(io::Error::other("Cancelled"));
        }
        let n = read_full(&mut fa, &mut ba)?;
        let m = read_full(&mut fb, &mut bb)?;
        if n != m || ba[..n] != bb[..m] {
            return Ok(false);
        }
        if n == 0 {
            return Ok(true);
        }
    }
}

fn read_full(file: &mut File, buf: &mut [u8]) -> io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        match file.read(&mut buf[filled..])? {
            0 => break,
            n => filled += n,
        }
    }
    Ok(filled)
}

struct Scan<'a> {
    left: &'a Path,
    right: &'a Path,
    excludes: GlobSet,
    by_content: bool,
    progress: &'a Progress,
    nodes: Vec<Node>,
    skipped: u64,
}

impl Scan<'_> {
    fn excluded(&self, name: &str, rel: &str) -> bool {
        self.excludes.is_match(name) || self.excludes.is_match(rel)
    }

    fn file_status(&self, rel: &str, l: &Meta, r: &Meta) -> Result<Status, String> {
        let dt = l.mtime_ms - r.mtime_ms;
        let by_time = |equal: Status| {
            if dt > MTIME_TOLERANCE_MS {
                Status::LeftNewer
            } else if dt < -MTIME_TOLERANCE_MS {
                Status::RightNewer
            } else {
                equal
            }
        };
        if !self.by_content {
            return Ok(by_time(if l.size == r.size { Status::Same } else { Status::Different }));
        }
        let same = l.size == r.size
            && same_content(&rel_path(self.left, rel), &rel_path(self.right, rel), self.progress)
                .map_err(|e| format!("{rel}: {e}"))?;
        Ok(if same { Status::Same } else { by_time(Status::Different) })
    }

    /// Adds the node of an entry that is on one or both sides, and what is below it.
    fn add(&mut self, name: String, rel: String, left: Option<Meta>, right: Option<Meta>) -> Result<usize, String> {
        self.progress.check()?;
        self.progress.items.fetch_add(1, Ordering::Relaxed);
        let dir = |m: &Option<Meta>| m.is_some_and(|m| m.dir);
        let mut counts = Counts::default();
        let mut children = Vec::new();
        let mut left = left;
        let mut right = right;
        let status = match (&left, &right) {
            (Some(l), Some(r)) if l.dir != r.dir => {
                counts.bump(Status::Conflict);
                Status::Conflict
            }
            _ if dir(&left) || dir(&right) => {
                let l = if left.is_some() { read_side(&rel_path(self.left, &rel), &mut self.skipped)? } else { Vec::new() };
                let r = if right.is_some() { read_side(&rel_path(self.right, &rel), &mut self.skipped)? } else { Vec::new() };
                let (mut i, mut j) = (0, 0);
                while i < l.len() || j < r.len() {
                    let (child, lm, rm) = match (l.get(i), r.get(j)) {
                        (Some(a), Some(b)) if a.0 == b.0 => {
                            i += 1;
                            j += 1;
                            (a.0.clone(), Some(a.1), Some(b.1))
                        }
                        (Some(a), Some(b)) if a.0 < b.0 => {
                            i += 1;
                            let _ = b;
                            (a.0.clone(), Some(a.1), None)
                        }
                        (Some(a), None) => {
                            i += 1;
                            (a.0.clone(), Some(a.1), None)
                        }
                        (_, Some(b)) => {
                            j += 1;
                            (b.0.clone(), None, Some(b.1))
                        }
                        (None, None) => unreachable!(),
                    };
                    let child_rel = if rel.is_empty() { child.clone() } else { format!("{rel}/{child}") };
                    if self.excluded(&child, &child_rel) {
                        continue;
                    }
                    let id = self.add(child, child_rel, lm, rm)?;
                    let node = &self.nodes[id];
                    counts.add(&node.counts);
                    if let (Some(m), Some(c)) = (left.as_mut(), node.left) {
                        m.size += c.size;
                    }
                    if let (Some(m), Some(c)) = (right.as_mut(), node.right) {
                        m.size += c.size;
                    }
                    children.push(id);
                }
                // A folder on one side with no files in it is still a difference.
                let lone = match (&left, &right) {
                    (Some(_), None) => Some(Status::LeftOnly),
                    (None, Some(_)) => Some(Status::RightOnly),
                    _ => None,
                };
                if let Some(status) = lone.filter(|_| counts.differences() == 0) {
                    counts.bump(status);
                }
                match (&left, &right) {
                    (Some(_), None) => Status::LeftOnly,
                    (None, Some(_)) => Status::RightOnly,
                    _ if counts.differences() > 0 => Status::Mixed,
                    _ => Status::Same,
                }
            }
            (Some(l), Some(r)) => {
                let status = self.file_status(&rel, l, r)?;
                counts.bump(status);
                status
            }
            (Some(_), None) => {
                counts.bump(Status::LeftOnly);
                Status::LeftOnly
            }
            (None, Some(_)) => {
                counts.bump(Status::RightOnly);
                Status::RightOnly
            }
            (None, None) => unreachable!(),
        };
        // Folders first, then names without regard to case.
        children.sort_by_cached_key(|&id| {
            let n = &self.nodes[id];
            (!n.is_dir(), n.name.to_lowercase(), n.name.clone())
        });
        self.nodes.push(Node { name, rel, left, right, status, counts, children });
        Ok(self.nodes.len() - 1)
    }
}

fn require_dir(path: &Path, side: &str) -> Result<Meta, String> {
    match fs::metadata(path) {
        Ok(md) if md.is_dir() => Ok(meta_of(&md)),
        Ok(_) => Err(format!("The {side} path is not a folder: {}", path.display())),
        Err(e) => Err(format!("Cannot open the {side} folder {}: {e}", path.display())),
    }
}

/// Compares two folders. The last node is the root.
pub fn compare(left: &Path, right: &Path, options: &CompareOptions, progress: &Progress) -> Result<Comparison, String> {
    let (lm, rm) = (require_dir(left, "left")?, require_dir(right, "right")?);
    let (lc, rc) = (fs::canonicalize(left).ok(), fs::canonicalize(right).ok());
    if let (Some(l), Some(r)) = (&lc, &rc) {
        if l == r {
            return Err("Left and right are the same folder.".into());
        }
        if l.starts_with(r) || r.starts_with(l) {
            return Err("One folder is inside the other; choose two separate folders.".into());
        }
    }
    let mut scan = Scan {
        left,
        right,
        excludes: build_excludes(&options.excludes)?,
        by_content: options.by_content,
        progress,
        nodes: Vec::new(),
        skipped: 0,
    };
    scan.add(String::new(), String::new(), Some(lm), Some(rm))?;
    Ok(Comparison { left: left.to_path_buf(), right: right.to_path_buf(), nodes: scan.nodes, skipped: scan.skipped })
}

impl Comparison {
    pub fn root(&self) -> usize {
        self.nodes.len() - 1
    }

    pub fn find(&self, rel: &str) -> Option<usize> {
        let mut at = self.root();
        for part in rel.split('/').filter(|p| !p.is_empty()) {
            at = *self.nodes[at].children.iter().find(|&&c| self.nodes[c].name == part)?;
        }
        Some(at)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    /// Copy new and newer files left to right.
    UpdateLtr,
    UpdateRtl,
    /// Make the right side identical to the left: copies, overwrites and deletes.
    MirrorLtr,
    MirrorRtl,
    /// Copy new and newer files both ways.
    TwoWay,
    /// Copy everything that differs left to right, deleting nothing.
    CopyLtr,
    CopyRtl,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Side {
    Left,
    Right,
}

impl Side {
    fn other(self) -> Side {
        if self == Side::Left { Side::Right } else { Side::Left }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OpKind {
    /// Create a folder on `to`.
    Mkdir,
    /// Copy a file that `to` does not have.
    Copy,
    /// Replace the file on `to`.
    Overwrite,
    /// Remove the file or folder from `to`.
    Delete,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Op {
    pub kind: OpKind,
    /// The side that changes.
    pub to: Side,
    pub rel: String,
    pub size: u64,
    /// What the source looked like when compared; checked again before copying.
    #[serde(skip)]
    source: Option<Meta>,
    /// What `to` had there when compared (nothing for a copy); checked again before it is replaced.
    #[serde(skip)]
    target: Option<Meta>,
    /// The node of a delete, whose contents are checked again before they go.
    #[serde(skip)]
    node: usize,
    /// A folder with nothing in it, which the preview lists as a copy.
    #[serde(skip)]
    pub empty: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub ops: Vec<Op>,
    /// Files that differ but were left alone, with the reason.
    pub skipped: Vec<SkippedItem>,
    pub copies: u64,
    pub overwrites: u64,
    pub deletes: u64,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SkippedItem {
    pub rel: String,
    pub reason: &'static str,
}

struct Planner<'a> {
    cmp: &'a Comparison,
    mode: Mode,
    plan: Plan,
    deletes: Vec<Op>,
}

impl Planner<'_> {
    fn meta(&self, id: usize, side: Side) -> Option<Meta> {
        let n = &self.cmp.nodes[id];
        if side == Side::Left { n.left } else { n.right }
    }

    /// Copies a whole subtree that exists only on `to.other()`.
    fn copy_tree(&mut self, id: usize, to: Side) {
        let n = &self.cmp.nodes[id];
        let source = self.meta(id, to.other());
        if n.is_dir() {
            let empty = n.children.is_empty();
            if empty {
                self.plan.copies += 1;
            }
            self.plan.ops.push(Op { kind: OpKind::Mkdir, to, rel: n.rel.clone(), size: 0, source: None, target: None, node: id, empty });
            for &child in &n.children {
                self.copy_tree(child, to);
            }
        } else {
            let size = source.map_or(0, |m| m.size);
            self.plan.copies += 1;
            self.plan.bytes += size;
            self.plan.ops.push(Op { kind: OpKind::Copy, to, rel: n.rel.clone(), size, source, target: None, node: id, empty: false });
        }
    }

    fn overwrite(&mut self, id: usize, to: Side) {
        let n = &self.cmp.nodes[id];
        let source = self.meta(id, to.other());
        let size = source.map_or(0, |m| m.size);
        self.plan.overwrites += 1;
        self.plan.bytes += size;
        let target = self.meta(id, to);
        self.plan.ops.push(Op { kind: OpKind::Overwrite, to, rel: n.rel.clone(), size, source, target, node: id, empty: false });
    }

    fn delete(&mut self, id: usize, to: Side) {
        let n = &self.cmp.nodes[id];
        self.plan.deletes += 1;
        let target = self.meta(id, to);
        self.deletes.push(Op { kind: OpKind::Delete, to, rel: n.rel.clone(), size: target.map_or(0, |m| m.size), source: None, target, node: id, empty: false });
    }

    fn skip(&mut self, id: usize, reason: &'static str) {
        self.plan.skipped.push(SkippedItem { rel: self.cmp.nodes[id].rel.clone(), reason });
    }

    fn visit(&mut self, id: usize) {
        use Mode::*;
        let n = &self.cmp.nodes[id];
        // The side a one-way mode writes to.
        let target = match self.mode {
            UpdateLtr | MirrorLtr | CopyLtr => Some(Side::Right),
            UpdateRtl | MirrorRtl | CopyRtl => Some(Side::Left),
            TwoWay => None,
        };
        let force = matches!(self.mode, MirrorLtr | MirrorRtl | CopyLtr | CopyRtl);
        let mirror = matches!(self.mode, MirrorLtr | MirrorRtl);
        match n.status {
            Status::Same => {}
            Status::Mixed => {
                for &child in &n.children {
                    self.visit(child);
                }
            }
            Status::LeftOnly | Status::RightOnly => {
                // The side that has the item.
                let has = if n.status == Status::LeftOnly { Side::Left } else { Side::Right };
                match target {
                    None => self.copy_tree(id, has.other()),
                    Some(t) if t != has => self.copy_tree(id, t),
                    Some(t) if mirror => self.delete(id, t),
                    Some(_) => {}
                }
            }
            Status::LeftNewer | Status::RightNewer => {
                let newer = if n.status == Status::LeftNewer { Side::Left } else { Side::Right };
                match target {
                    None => self.overwrite(id, newer.other()),
                    Some(t) if t != newer || force => self.overwrite(id, t),
                    Some(_) => {}
                }
            }
            Status::Different => match target {
                Some(t) if force => self.overwrite(id, t),
                _ => self.skip(id, "Files differ but neither side is newer"),
            },
            Status::Conflict => self.skip(id, "A file on one side and a folder on the other"),
        }
    }
}

/// What a sync would do, limited to `scope` (paths below the compared folders) when it is not empty.
pub fn plan(cmp: &Comparison, mode: Mode, scope: &[String]) -> Result<Plan, String> {
    let mut planner = Planner { cmp, mode, plan: Plan::default(), deletes: Vec::new() };
    if scope.is_empty() {
        planner.visit(cmp.root());
    } else {
        let mut seen = HashSet::new();
        for rel in scope {
            // An item inside another selected item is already covered.
            if scope.iter().any(|other| other != rel && rel.starts_with(&format!("{other}/"))) || !seen.insert(rel) {
                continue;
            }
            let id = cmp.find(rel).ok_or_else(|| format!("Not in the comparison: {rel}"))?;
            planner.ensure_parents(id);
            planner.visit(id);
        }
    }
    let Planner { mut plan, deletes, .. } = planner;
    plan.ops.extend(deletes);
    Ok(plan)
}

impl Planner<'_> {
    /// A selected item may sit in a folder its destination does not have yet.
    fn ensure_parents(&mut self, id: usize) {
        let n = &self.cmp.nodes[id];
        let to = match (n.status, self.mode) {
            (Status::LeftOnly, Mode::UpdateLtr | Mode::MirrorLtr | Mode::CopyLtr | Mode::TwoWay) => Side::Right,
            (Status::RightOnly, Mode::UpdateRtl | Mode::MirrorRtl | Mode::CopyRtl | Mode::TwoWay) => Side::Left,
            _ => return,
        };
        let parts: Vec<&str> = n.rel.split('/').collect();
        for depth in 1..parts.len() {
            let rel = parts[..depth].join("/");
            let missing = self.cmp.find(&rel).is_some_and(|p| self.meta(p, to).is_none());
            if missing && !self.plan.ops.iter().any(|op| op.kind == OpKind::Mkdir && op.rel == rel) {
                self.plan.ops.push(Op { kind: OpKind::Mkdir, to, rel, size: 0, source: None, target: None, node: 0, empty: false });
            }
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Failure {
    pub rel: String,
    pub error: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub copied: u64,
    pub deleted: u64,
    /// Empty folders created.
    pub folders: u64,
    pub bytes: u64,
    pub failures: Vec<Failure>,
    pub cancelled: bool,
}

const CHANGED: &str = "It changed since the comparison; compare again";

fn unchanged(md: &fs::Metadata, expected: &Meta) -> bool {
    let now = meta_of(md);
    md.is_file() && !expected.dir && now.size == expected.size && now.mtime_ms == expected.mtime_ms && now.changed_ns == expected.changed_ns
}

/// Copies `from` over `to`, which must still be what the comparison saw: `target`, or nothing.
fn copy_file(from: &Path, to: &Path, expected: Option<Meta>, target: Option<Meta>, progress: &Progress) -> Result<u64, String> {
    let md = fs::symlink_metadata(from).map_err(|e| e.to_string())?;
    if !md.is_file() {
        return Err("The source is no longer a file".into());
    }
    if expected.is_some_and(|m| !unchanged(&md, &m)) {
        return Err("The source changed since the comparison; compare again".into());
    }
    match (fs::symlink_metadata(to), target) {
        (Err(e), None) if e.kind() == io::ErrorKind::NotFound => {}
        (Ok(now), Some(was)) if unchanged(&now, &was) => {}
        (Err(e), _) if e.kind() != io::ErrorKind::NotFound => return Err(e.to_string()),
        _ => return Err("The destination changed since the comparison; compare again".into()),
    }
    let dir = to.parent().ok_or("No destination folder")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    // Written beside the destination, then renamed over it, so a failed copy leaves the old file whole.
    let name = to.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let temp = dir.join(format!(".{name}.sidesync-tmp"));
    let result = (|| -> io::Result<u64> {
        let mut input = File::open(from)?;
        let mut output = File::create(&temp)?;
        let mut buf = vec![0u8; 1 << 18];
        let mut written = 0u64;
        loop {
            if progress.cancelled.load(Ordering::Relaxed) {
                return Err(io::Error::other("Cancelled"));
            }
            let n = input.read(&mut buf)?;
            if n == 0 {
                break;
            }
            io::Write::write_all(&mut output, &buf[..n])?;
            written += n as u64;
            progress.bytes.fetch_add(n as u64, Ordering::Relaxed);
        }
        output.set_permissions(md.permissions())?;
        output.set_modified(md.modified()?)?;
        output.sync_all()?;
        drop(output);
        fs::rename(&temp, to)?;
        Ok(written)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result.map_err(|e| e.to_string())
}

impl Comparison {
    /// Whether `side` still holds below `id` exactly what was compared: nothing changed, added or left out.
    fn intact(&self, id: usize, side: Side) -> bool {
        let n = &self.nodes[id];
        let (base, meta) = if side == Side::Left { (&self.left, n.left) } else { (&self.right, n.right) };
        let (Some(meta), Ok(md)) = (meta, fs::symlink_metadata(rel_path(base, &n.rel))) else { return false };
        if !meta.dir {
            return unchanged(&md, &meta);
        }
        let Ok(reader) = fs::read_dir(rel_path(base, &n.rel)) else { return false };
        let known: Vec<usize> =
            n.children.iter().copied().filter(|&c| if side == Side::Left { self.nodes[c].left } else { self.nodes[c].right }.is_some()).collect();
        let mut found = 0;
        for entry in reader {
            let Ok(entry) = entry else { return false };
            let name = entry.file_name();
            if !known.iter().any(|&c| name.to_str() == Some(self.nodes[c].name.as_str())) {
                return false;
            }
            found += 1;
        }
        md.is_dir() && found == known.len() && known.iter().all(|&c| self.intact(c, side))
    }

    /// Removes what was compared below `id` on `side`, and nothing else: a file that changed stays, and so
    /// does a folder holding anything the comparison did not see (an excluded name, a new file).
    /// `removed` counts what went, also when the rest stayed.
    fn remove(&self, id: usize, side: Side, to_trash: bool, removed: &mut u64) -> Result<(), String> {
        let n = &self.nodes[id];
        let (base, meta) = if side == Side::Left { (&self.left, n.left) } else { (&self.right, n.right) };
        let path = rel_path(base, &n.rel);
        if self.intact(id, side) {
            delete(&path, to_trash)?;
            *removed += 1;
            return Ok(());
        }
        if !meta.is_some_and(|m| m.dir) || !fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
            return Err(CHANGED.into());
        }
        let mut kept = false;
        for &child in &n.children {
            let there = if side == Side::Left { self.nodes[child].left } else { self.nodes[child].right };
            if there.is_some() {
                kept |= self.remove(child, side, to_trash, removed).is_err();
            }
        }
        // Only an empty folder goes.
        if kept || fs::remove_dir(&path).is_err() {
            return Err("Kept: it holds items that were left out of the comparison or changed since".into());
        }
        *removed += 1;
        Ok(())
    }
}

fn delete(path: &Path, to_trash: bool) -> Result<(), String> {
    let md = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if to_trash {
        trash::delete(path).map_err(|e| format!("Could not move to the trash: {e}"))
    } else if md.is_dir() {
        fs::remove_dir_all(path).map_err(|e| e.to_string())
    } else {
        fs::remove_file(path).map_err(|e| e.to_string())
    }
}

/// Carries out a plan. One failed item does not stop the rest.
pub fn apply(cmp: &Comparison, plan: &Plan, to_trash: bool, progress: &Progress) -> Outcome {
    progress.total_items.store(plan.ops.len() as u64, Ordering::Relaxed);
    progress.total_bytes.store(plan.bytes, Ordering::Relaxed);
    let mut outcome = Outcome::default();
    for op in &plan.ops {
        if progress.cancelled.load(Ordering::Relaxed) {
            outcome.cancelled = true;
            break;
        }
        let (to_base, from_base) = match op.to {
            Side::Left => (&cmp.left, &cmp.right),
            Side::Right => (&cmp.right, &cmp.left),
        };
        let target = rel_path(to_base, &op.rel);
        let result = match op.kind {
            OpKind::Mkdir => fs::create_dir_all(&target).map(|()| outcome.folders += u64::from(op.empty)).map_err(|e| e.to_string()),
            OpKind::Copy | OpKind::Overwrite => {
                copy_file(&rel_path(from_base, &op.rel), &target, op.source, op.target, progress).map(|bytes| {
                    outcome.copied += 1;
                    outcome.bytes += bytes;
                })
            }
            OpKind::Delete => cmp.remove(op.node, op.to, to_trash, &mut outcome.deleted),
        };
        progress.items.fetch_add(1, Ordering::Relaxed);
        if let Err(error) = result {
            if error == "Cancelled" {
                outcome.cancelled = true;
                break;
            }
            outcome.failures.push(Failure { rel: op.rel.clone(), error });
        }
    }
    outcome
}

/// Removes one item from one side.
pub fn delete_item(cmp: &Comparison, side: Side, rel: &str, to_trash: bool) -> Result<(), String> {
    match cmp.find(rel) {
        Some(id) if !rel.is_empty() => cmp.remove(id, side, to_trash, &mut 0),
        _ => Err(format!("Not in the comparison: {rel}")),
    }
}

#[cfg(test)]
mod tests;
