use super::*;
use std::time::{Duration, SystemTime};
use tempfile::TempDir;

fn write(base: &Path, rel: &str, content: &str, age_secs: u64) {
    let path = rel_path(base, rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, content).unwrap();
    let time = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000 - age_secs);
    File::options().write(true).open(&path).unwrap().set_modified(time).unwrap();
}

fn read(base: &Path, rel: &str) -> Option<String> {
    fs::read_to_string(rel_path(base, rel)).ok()
}

struct Fixture {
    _dir: TempDir,
    left: PathBuf,
    right: PathBuf,
}

/// same.txt equal; new-left.txt and docs/only-left/ on the left; old.txt newer on the left;
/// fresh.txt newer on the right; right-only.txt on the right; odd.txt differs with equal times.
fn fixture() -> Fixture {
    let dir = TempDir::new().unwrap();
    let (left, right) = (dir.path().join("left"), dir.path().join("right"));
    fs::create_dir_all(&left).unwrap();
    fs::create_dir_all(&right).unwrap();
    write(&left, "same.txt", "same", 100);
    write(&right, "same.txt", "same", 100);
    write(&left, "new-left.txt", "L", 100);
    write(&left, "docs/only-left/a.txt", "aaa", 100);
    write(&left, "docs/old.txt", "left is newer", 10);
    write(&right, "docs/old.txt", "old", 500);
    write(&left, "fresh.txt", "stale", 900);
    write(&right, "fresh.txt", "right is newer", 20);
    write(&right, "right-only.txt", "R", 100);
    write(&left, "odd.txt", "one", 100);
    write(&right, "odd.txt", "three", 100);
    Fixture { _dir: dir, left, right }
}

fn options() -> CompareOptions {
    CompareOptions { excludes: vec![], by_content: false }
}

fn run(f: &Fixture) -> Comparison {
    compare(&f.left, &f.right, &options(), &Progress::default()).unwrap()
}

fn status(cmp: &Comparison, rel: &str) -> Status {
    cmp.nodes[cmp.find(rel).unwrap()].status
}

fn sync(f: &Fixture, mode: Mode) -> (Plan, Outcome) {
    let cmp = run(f);
    let plan = plan(&cmp, mode, &[]).unwrap();
    let outcome = apply(&cmp, &plan, false, &Progress::default());
    assert!(outcome.failures.is_empty(), "{:?}", outcome.failures);
    (plan, outcome)
}

#[test]
fn compare_classifies_every_item() {
    let f = fixture();
    let cmp = run(&f);
    assert_eq!(status(&cmp, "same.txt"), Status::Same);
    assert_eq!(status(&cmp, "new-left.txt"), Status::LeftOnly);
    assert_eq!(status(&cmp, "docs"), Status::Mixed);
    assert_eq!(status(&cmp, "docs/only-left"), Status::LeftOnly);
    assert_eq!(status(&cmp, "docs/old.txt"), Status::LeftNewer);
    assert_eq!(status(&cmp, "fresh.txt"), Status::RightNewer);
    assert_eq!(status(&cmp, "right-only.txt"), Status::RightOnly);
    assert_eq!(status(&cmp, "odd.txt"), Status::Different);
    let root = &cmp.nodes[cmp.root()];
    assert_eq!(
        root.counts,
        Counts { same: 1, left_only: 2, right_only: 1, left_newer: 1, right_newer: 1, different: 1, conflict: 0 }
    );
    // Folders come first.
    assert_eq!(cmp.nodes[root.children[0]].name, "docs");
    assert_eq!(cmp.nodes[cmp.find("docs").unwrap()].left.unwrap().size, 3 + 13);
}

#[test]
fn excludes_and_content_comparison() {
    let f = fixture();
    write(&f.left, "node_modules/x.js", "x", 1);
    write(&f.left, "touched.txt", "equal", 10);
    write(&f.right, "touched.txt", "equal", 500);
    let by_name = CompareOptions { excludes: vec!["node_modules".into(), "*.txt".into()], by_content: false };
    let cmp = compare(&f.left, &f.right, &by_name, &Progress::default()).unwrap();
    assert!(cmp.find("node_modules").is_none());
    // What is left of docs/only-left is an empty folder on the left.
    assert_eq!(cmp.nodes[cmp.root()].counts.left_only, 1);
    assert_eq!(cmp.nodes[cmp.root()].counts.differences(), 1);

    let by_content = CompareOptions { excludes: vec![], by_content: true };
    let cmp = compare(&f.left, &f.right, &by_content, &Progress::default()).unwrap();
    assert_eq!(status(&cmp, "touched.txt"), Status::Same);
    assert_eq!(status(&cmp, "docs/old.txt"), Status::LeftNewer);
    assert_eq!(status(&run(&f), "touched.txt"), Status::LeftNewer);
}

#[test]
fn rejects_bad_folders() {
    let f = fixture();
    let p = Progress::default();
    assert!(compare(&f.left, &f.left, &options(), &p).is_err());
    assert!(compare(&f.left, &f.left.join("docs"), &options(), &p).is_err());
    assert!(compare(&f.left, &f.right.join("missing"), &options(), &p).is_err());
    assert!(compare(&f.left, &f.right, &CompareOptions { excludes: vec!["[".into()], by_content: false }, &p).is_err());
}

#[test]
fn update_copies_new_and_newer_only() {
    let f = fixture();
    let (plan, outcome) = sync(&f, Mode::UpdateLtr);
    assert_eq!((plan.copies, plan.overwrites, plan.deletes), (2, 1, 0));
    assert_eq!(outcome.copied, 3);
    assert_eq!(read(&f.right, "new-left.txt").as_deref(), Some("L"));
    assert_eq!(read(&f.right, "docs/only-left/a.txt").as_deref(), Some("aaa"));
    assert_eq!(read(&f.right, "docs/old.txt").as_deref(), Some("left is newer"));
    // Untouched: newer on the right, only on the right, and undecidable.
    assert_eq!(read(&f.right, "fresh.txt").as_deref(), Some("right is newer"));
    assert_eq!(read(&f.right, "right-only.txt").as_deref(), Some("R"));
    assert_eq!(read(&f.right, "odd.txt").as_deref(), Some("three"));
    assert_eq!(plan.skipped.len(), 1);
    assert_eq!(read(&f.left, "fresh.txt").as_deref(), Some("stale"));
    // Copies keep the modification time, so the next comparison finds them equal.
    assert_eq!(status(&run(&f), "docs/old.txt"), Status::Same);
}

#[test]
fn mirror_makes_the_target_identical() {
    let f = fixture();
    let (plan, _) = sync(&f, Mode::MirrorLtr);
    assert_eq!((plan.copies, plan.overwrites, plan.deletes), (2, 3, 1));
    assert!(read(&f.right, "right-only.txt").is_none());
    assert_eq!(read(&f.right, "fresh.txt").as_deref(), Some("stale"));
    assert_eq!(read(&f.right, "odd.txt").as_deref(), Some("one"));
    let cmp = run(&f);
    assert_eq!(cmp.nodes[cmp.root()].counts.differences(), 0);
    // The left side is never written by a left-to-right sync.
    assert_eq!(read(&f.left, "fresh.txt").as_deref(), Some("stale"));
}

#[test]
fn mirror_right_to_left_deletes_left_orphans() {
    let f = fixture();
    sync(&f, Mode::MirrorRtl);
    assert!(read(&f.left, "new-left.txt").is_none());
    assert!(!f.left.join("docs/only-left").exists());
    assert_eq!(read(&f.left, "right-only.txt").as_deref(), Some("R"));
    let cmp = run(&f);
    assert_eq!(cmp.nodes[cmp.root()].counts.differences(), 0);
}

#[test]
fn two_way_merges_and_deletes_nothing() {
    let f = fixture();
    let (plan, _) = sync(&f, Mode::TwoWay);
    assert_eq!(plan.deletes, 0);
    assert_eq!(read(&f.left, "right-only.txt").as_deref(), Some("R"));
    assert_eq!(read(&f.right, "new-left.txt").as_deref(), Some("L"));
    assert_eq!(read(&f.left, "fresh.txt").as_deref(), Some("right is newer"));
    assert_eq!(read(&f.right, "docs/old.txt").as_deref(), Some("left is newer"));
    let cmp = run(&f);
    assert_eq!(cmp.nodes[cmp.root()].counts.differences(), 1); // odd.txt
}

#[test]
fn scope_limits_the_plan_and_creates_missing_parents() {
    let f = fixture();
    write(&f.left, "deep/er/file.txt", "d", 5);
    let cmp = run(&f);
    let plan = plan(&cmp, Mode::CopyLtr, &["deep/er/file.txt".into(), "odd.txt".into()]).unwrap();
    let outcome = apply(&cmp, &plan, false, &Progress::default());
    assert!(outcome.failures.is_empty(), "{:?}", outcome.failures);
    assert_eq!(read(&f.right, "deep/er/file.txt").as_deref(), Some("d"));
    assert_eq!(read(&f.right, "odd.txt").as_deref(), Some("one"));
    assert!(read(&f.right, "new-left.txt").is_none());
    assert!(super::plan(&cmp, Mode::CopyLtr, &["nope".into()]).is_err());
}

#[test]
fn a_source_changed_after_comparing_is_not_copied() {
    let f = fixture();
    let cmp = run(&f);
    let plan = plan(&cmp, Mode::UpdateLtr, &[]).unwrap();
    write(&f.left, "new-left.txt", "changed afterwards", 1);
    let outcome = apply(&cmp, &plan, false, &Progress::default());
    assert_eq!(outcome.failures.len(), 1);
    assert_eq!(outcome.failures[0].rel, "new-left.txt");
    assert!(read(&f.right, "new-left.txt").is_none());
    assert_eq!(outcome.copied, 2);
}

#[test]
fn file_against_folder_is_a_conflict_left_alone() {
    let f = fixture();
    write(&f.left, "thing", "a file", 5);
    write(&f.right, "thing/inner.txt", "in a folder", 5);
    let cmp = run(&f);
    assert_eq!(status(&cmp, "thing"), Status::Conflict);
    let plan = plan(&cmp, Mode::MirrorLtr, &[]).unwrap();
    assert!(plan.ops.iter().all(|op| !op.rel.starts_with("thing")));
    assert!(plan.skipped.iter().any(|s| s.rel == "thing"));
}

#[test]
fn cancelling_stops_a_comparison_and_a_sync() {
    let f = fixture();
    let progress = Progress::default();
    progress.cancelled.store(true, Ordering::Relaxed);
    assert_eq!(compare(&f.left, &f.right, &options(), &progress).unwrap_err(), "Cancelled");
    let cmp = run(&f);
    let plan = plan(&cmp, Mode::MirrorLtr, &[]).unwrap();
    let outcome = apply(&cmp, &plan, false, &progress);
    assert!(outcome.cancelled);
    assert_eq!(outcome.copied + outcome.deleted, 0);
}

#[test]
fn delete_item_removes_one_side() {
    let f = fixture();
    let cmp = run(&f);
    delete_item(&cmp, Side::Left, "docs/only-left", false).unwrap();
    assert!(!f.left.join("docs/only-left").exists());
    assert!(delete_item(&cmp, Side::Left, "", false).is_err());
}

#[test]
fn a_destination_changed_after_comparing_is_kept() {
    let f = fixture();
    let cmp = run(&f);
    let plan = plan(&cmp, Mode::MirrorLtr, &[]).unwrap();
    // Edited, created and edited again on the right, between the preview and the sync.
    write(&f.right, "docs/old.txt", "edited on the right", 1);
    write(&f.right, "new-left.txt", "appeared on the right", 1);
    write(&f.right, "right-only.txt", "edited before the delete", 1);
    let outcome = apply(&cmp, &plan, false, &Progress::default());
    let failed: Vec<&str> = outcome.failures.iter().map(|f| f.rel.as_str()).collect();
    assert_eq!(failed, ["docs/old.txt", "new-left.txt", "right-only.txt"]);
    assert_eq!(read(&f.right, "docs/old.txt").as_deref(), Some("edited on the right"));
    assert_eq!(read(&f.right, "new-left.txt").as_deref(), Some("appeared on the right"));
    assert_eq!(read(&f.right, "right-only.txt").as_deref(), Some("edited before the delete"));
    // The rest of the plan still ran.
    assert_eq!(read(&f.right, "fresh.txt").as_deref(), Some("stale"));
    assert!(!f.right.join(".old.txt.sidesync-tmp").exists());
}

#[test]
fn mirror_keeps_what_the_comparison_left_out() {
    let f = fixture();
    write(&f.right, "discard/protected.tmp", "keep me", 5);
    write(&f.right, "discard/gone.txt", "x", 5);
    write(&f.right, "discard/sub/gone-too.txt", "y", 5);
    write(&f.right, "whole/a.txt", "z", 5);
    let opts = CompareOptions { excludes: vec!["*.tmp".into()], by_content: false };
    let cmp = compare(&f.left, &f.right, &opts, &Progress::default()).unwrap();
    let plan = plan(&cmp, Mode::MirrorLtr, &[]).unwrap();
    // A file that appears after the comparison is kept as well.
    write(&f.right, "whole/late.txt", "new", 1);
    let outcome = apply(&cmp, &plan, false, &Progress::default());
    assert_eq!(read(&f.right, "discard/protected.tmp").as_deref(), Some("keep me"));
    assert!(!f.right.join("discard/gone.txt").exists());
    assert!(!f.right.join("discard/sub").exists());
    assert_eq!(read(&f.right, "whole/late.txt").as_deref(), Some("new"));
    assert!(!f.right.join("whole/a.txt").exists());
    assert!(!f.right.join("right-only.txt").exists());
    let mut failed: Vec<&str> = outcome.failures.iter().map(|f| f.rel.as_str()).collect();
    failed.sort();
    assert_eq!(failed, ["discard", "whole"]);
    assert!(outcome.failures[0].error.starts_with("Kept"));
}

#[test]
fn empty_folders_on_one_side_are_differences() {
    let f = fixture();
    fs::create_dir_all(f.left.join("shared/empty")).unwrap();
    fs::create_dir_all(f.right.join("shared")).unwrap();
    fs::create_dir_all(f.left.join("hollow")).unwrap();
    fs::create_dir_all(f.right.join("spare/inner")).unwrap();
    let cmp = run(&f);
    assert_eq!(status(&cmp, "shared"), Status::Mixed);
    assert_eq!(status(&cmp, "shared/empty"), Status::LeftOnly);
    let before = cmp.nodes[cmp.root()].counts;
    assert_eq!((before.left_only, before.right_only), (4, 2));
    let (plan, outcome) = sync(&f, Mode::MirrorLtr);
    assert_eq!((plan.copies, plan.deletes), (4, 2));
    assert_eq!((outcome.copied, outcome.folders), (2 + plan.overwrites, 2));
    assert!(f.right.join("shared/empty").is_dir());
    assert!(f.right.join("hollow").is_dir());
    assert!(!f.right.join("spare").exists());
    assert_eq!(run(&f).nodes.last().unwrap().counts.differences(), 0);
}

#[test]
fn a_destination_rewritten_with_the_same_size_and_time_is_kept() {
    let f = fixture();
    write(&f.left, "note.txt", "new!", 100);
    write(&f.right, "note.txt", "old", 900);
    let cmp = run(&f);
    let plan = plan(&cmp, Mode::UpdateLtr, &["note.txt".into()]).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    write(&f.right, "note.txt", "NEW", 900);
    let outcome = apply(&cmp, &plan, false, &Progress::default());
    assert_eq!(read(&f.right, "note.txt").as_deref(), Some("NEW"));
    assert_eq!((outcome.copied, outcome.failures.len()), (0, 1));
}

#[test]
fn a_folder_delete_that_keeps_some_items_counts_what_went() {
    let f = fixture();
    write(&f.right, "gone/a.txt", "a", 5);
    write(&f.right, "gone/keep.tmp", "keep", 5);
    let opts = CompareOptions { excludes: vec!["*.tmp".into()], by_content: false };
    let cmp = compare(&f.left, &f.right, &opts, &Progress::default()).unwrap();
    let plan = plan(&cmp, Mode::MirrorLtr, &["gone".into()]).unwrap();
    let outcome = apply(&cmp, &plan, false, &Progress::default());
    assert!(read(&f.right, "gone/a.txt").is_none());
    assert!(read(&f.right, "gone/keep.tmp").is_some());
    assert_eq!((outcome.deleted, outcome.failures.len()), (1, 1));
}
