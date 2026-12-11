//! SideSync's Rust: folder comparison and sync for the TSX app, which imports
//! `SideSync` from `sidesync-native`.

mod engine;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, OnceLock};

use engine::{Comparison, CompareOptions, Mode, Plan, Progress, Side};
use nsh_core::file_dialog::OpenDialog;
use nsh_core::prelude::*;
use serde_json::{Value, json};

/// How many planned actions and skipped items a preview lists.
const PREVIEW_LIMIT: usize = 500;

#[derive(Default)]
struct State {
    next_id: u64,
    /// The latest comparison and the latest plan made from it.
    comparison: Option<(u64, Arc<Comparison>)>,
    plan: Option<(u64, Arc<Plan>)>,
    progress: HashMap<String, Arc<Progress>>,
}

fn state() -> std::sync::MutexGuard<'static, State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

fn text<'a>(data: &'a Value, key: &str) -> Result<&'a str, String> {
    data[key].as_str().ok_or_else(|| format!("Missing \"{key}\""))
}

fn comparison(data: &Value) -> Result<Arc<Comparison>, String> {
    let id = data["session"].as_u64();
    match &state().comparison {
        Some((current, cmp)) if Some(*current) == id => Ok(cmp.clone()),
        _ => Err("The comparison is out of date; compare again.".into()),
    }
}

fn progress(data: &Value) -> Arc<Progress> {
    let token = data["token"].as_str().unwrap_or_default().to_owned();
    state().progress.entry(token).or_default().clone()
}

fn node_json(cmp: &Comparison, id: usize) -> Value {
    let n = &cmp.nodes[id];
    json!({
        "name": n.name,
        "rel": n.rel,
        "dir": n.is_dir(),
        "left": n.left,
        "right": n.right,
        "status": n.status,
        "counts": n.counts,
        "hasChildren": !n.children.is_empty(),
    })
}

fn dispatch(route: &str, data: &Value) -> Result<Value, String> {
    match route {
        "/compare" => {
            let options: CompareOptions = serde_json::from_value(data.clone()).map_err(|e| e.to_string())?;
            let (left, right) = (PathBuf::from(text(data, "left")?), PathBuf::from(text(data, "right")?));
            let progress = progress(data);
            // A comparison that fails leaves nothing to sync from.
            {
                let mut state = state();
                state.comparison = None;
                state.plan = None;
            }
            let result = engine::compare(&left, &right, &options, &progress);
            let mut state = state();
            state.progress.remove(data["token"].as_str().unwrap_or_default());
            let cmp = Arc::new(result?);
            state.next_id += 1;
            let session = state.next_id;
            state.comparison = Some((session, cmp.clone()));
            state.plan = None;
            Ok(json!({ "session": session, "skipped": cmp.skipped, "root": node_json(&cmp, cmp.root()) }))
        }
        "/children" => {
            let cmp = comparison(data)?;
            let id = cmp.find(text(data, "rel")?).ok_or("No such folder in the comparison")?;
            Ok(cmp.nodes[id].children.iter().map(|&c| node_json(&cmp, c)).collect())
        }
        "/plan" => {
            let cmp = comparison(data)?;
            let mode: Mode = serde_json::from_value(data["mode"].clone()).map_err(|e| e.to_string())?;
            let scope: Vec<String> = serde_json::from_value(data["scope"].clone()).unwrap_or_default();
            let plan = Arc::new(engine::plan(&cmp, mode, &scope)?);
            let mut state = state();
            state.next_id += 1;
            let id = state.next_id;
            state.plan = Some((id, plan.clone()));
            Ok(json!({
                "plan": id,
                "copies": plan.copies,
                "overwrites": plan.overwrites,
                "deletes": plan.deletes,
                "bytes": plan.bytes,
                "actions": plan.ops.iter().filter(|op| op.kind != engine::OpKind::Mkdir || op.empty).take(PREVIEW_LIMIT).collect::<Vec<_>>(),
                "skipped": plan.skipped.iter().take(PREVIEW_LIMIT).collect::<Vec<_>>(),
                "skippedCount": plan.skipped.len(),
            }))
        }
        "/apply" => {
            let cmp = comparison(data)?;
            let plan = match &state().plan {
                Some((id, plan)) if Some(*id) == data["plan"].as_u64() => plan.clone(),
                _ => return Err("The preview is out of date; preview again.".into()),
            };
            let progress = progress(data);
            let mut outcome = engine::apply(&cmp, &plan, data["trash"].as_bool().unwrap_or(true), &progress);
            let mut state = state();
            state.progress.remove(data["token"].as_str().unwrap_or_default());
            // The folders changed: the comparison no longer describes them.
            state.plan = None;
            let failed = outcome.failures.len();
            outcome.failures.truncate(PREVIEW_LIMIT);
            let mut value = serde_json::to_value(&outcome).map_err(|e| e.to_string())?;
            value["failureCount"] = json!(failed);
            Ok(value)
        }
        "/delete" => {
            let cmp = comparison(data)?;
            let side: Side = serde_json::from_value(data["side"].clone()).map_err(|e| e.to_string())?;
            engine::delete_item(&cmp, side, text(data, "rel")?, data["trash"].as_bool().unwrap_or(true))?;
            Ok(Value::Null)
        }
        "/progress" => {
            let p = progress(data);
            Ok(json!({
                "items": p.items.load(Ordering::Relaxed),
                "totalItems": p.total_items.load(Ordering::Relaxed),
                "bytes": p.bytes.load(Ordering::Relaxed),
                "totalBytes": p.total_bytes.load(Ordering::Relaxed),
            }))
        }
        "/cancel" => {
            progress(data).cancelled.store(true, Ordering::Relaxed);
            Ok(Value::Null)
        }
        _ => Err(format!("Unknown route {route}")),
    }
}

/// Compares and syncs folders.
#[module]
pub struct SideSync;

#[module]
impl SideSync {
    /// Runs an operation with a JSON payload and resolves its JSON result.
    pub async fn request(route: String, body: String) -> Result<String, String> {
        let data: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
        let result = match route.as_str() {
            // Answered at once, while a comparison or a sync runs on a worker.
            "/progress" | "/cancel" => dispatch(&route, &data),
            _ => blocking(move || dispatch(&route, &data)).await.map_err(|e| e.to_string())?,
        };
        result.map(|value| value.to_string())
    }

    /// Shows the system's folder dialog; resolves the folder, or "" when cancelled.
    pub async fn pick_folder(title: String) -> Result<String, String> {
        let picked = pick_paths(OpenDialog::folders().title(title).button_label("Choose")).await?;
        Ok(picked
            .and_then(|paths| paths.into_iter().next())
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default())
    }

    /// Shows a file or folder selected in the system's file manager.
    pub async fn reveal(path: String) -> Result<(), String> {
        reveal_path(path).await
    }
}

/// What the nshm exports to TSX, imported from `sidesync-native`.
#[native_module("sidesync-native")]
fn native(registry: &mut Registry) {
    registry.module::<SideSync>();
}
