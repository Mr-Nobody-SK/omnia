#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod file_engine;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use file_engine::{
    compute_hashes_streaming, read_file_request, read_hex_slice, read_raw_bytes, read_text_slice,
    FileHashesResponse, FileResponse, HexSliceResponse, ReadRequest, TextChunkResponse,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, FilePath};

struct AppState {
    initial_file: Mutex<Option<String>>,
    allowed_paths: Mutex<HashSet<PathBuf>>,
}

#[used]
static APP_AUTHOR_SIGNATURE: &[u8] = b"Omnia | One Reader for Everything | Author: MR NOBODY\0";

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TextHighlight {
    start: usize,
    end: usize,
    color: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct FileAnnotations {
    #[serde(default)]
    text_notes: Vec<serde_json::Value>,
    #[serde(default)]
    pencil_strokes: Vec<serde_json::Value>,
}

fn normalize_path(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) {
        return canon;
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(p_canon) = fs::canonicalize(parent) {
            return p_canon.join(name);
        }
    }
    path.to_path_buf()
}

fn app_data_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(normalize_path(&dir))
}

fn highlights_store_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_root(app)?.join("highlights.json"))
}

fn annotations_store_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_root(app)?.join("annotations.json"))
}

fn authorized_store_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_root(app)?.join("authorized_paths.json"))
}

fn is_protected_app_path(app: &AppHandle, target: &Path) -> bool {
    if let Ok(root) = app_data_root(app) {
        return target.starts_with(root);
    }
    false
}

fn persist_allowed_paths(app: &AppHandle, set: &HashSet<PathBuf>) {
    if let Ok(store) = authorized_store_path(app) {
        let list: Vec<String> = set
            .iter()
            .take(250)
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        if let Ok(json) = serde_json::to_string_pretty(&list) {
            let _ = fs::write(store, json);
        }
    }
}

fn load_persisted_allowed_paths(app: &AppHandle) -> HashSet<PathBuf> {
    let mut set = HashSet::new();
    if let Ok(store) = authorized_store_path(app) {
        if let Ok(raw) = fs::read_to_string(store) {
            if let Ok(list) = serde_json::from_str::<Vec<String>>(&raw) {
                for p in list {
                    let norm = normalize_path(Path::new(&p));
                    if !is_protected_app_path(app, &norm) {
                        set.insert(norm);
                    }
                }
            }
        }
    }
    set
}

fn authorize_path(app: &AppHandle, state: &AppState, raw: &Path) {
    let norm = normalize_path(raw);
    if is_protected_app_path(app, &norm) {
        return;
    }
    if let Ok(mut guard) = state.allowed_paths.lock() {
        if guard.insert(norm) {
            persist_allowed_paths(app, &guard);
        }
    }
}

fn check_path_allowed(set: &HashSet<PathBuf>, protected_root: Option<&Path>, raw_path: &str) -> Result<PathBuf, String> {
    let norm = normalize_path(Path::new(raw_path));
    if let Some(root) = protected_root {
        if norm.starts_with(root) {
            return Err("Access denied: protected application storage path.".into());
        }
    }
    if set.contains(&norm) {
        Ok(norm)
    } else {
        Err("Access denied: file was not opened through a user dialog or drag-and-drop.".into())
    }
}

fn verify_allowed(app: &AppHandle, state: &State<AppState>, file_path: &str) -> Result<(), String> {
    let protected = app_data_root(app).ok();
    let guard = state
        .allowed_paths
        .lock()
        .map_err(|_| "Security state lock failed".to_string())?;
    check_path_allowed(&guard, protected.as_deref(), file_path).map(|_| ())
}

#[tauri::command]
fn get_initial_file(state: State<AppState>) -> Option<String> {
    state.initial_file.lock().ok().and_then(|mut g| g.take())
}

#[tauri::command]
async fn pick_open_files(app: AppHandle, state: State<'_, AppState>, title: String, multiple: bool) -> Result<Vec<String>, String> {
    let app_clone = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let builder = app_clone
            .dialog()
            .file()
            .set_title(&title)
            .add_filter("All Files", &["*"]);
        if multiple {
            builder.blocking_pick_files().unwrap_or_default()
        } else {
            builder.blocking_pick_file().into_iter().collect()
        }
    })
    .await
    .map_err(|e| format!("Dialog worker error: {}", e))?;

    let mut out = Vec::new();
    for fp in picked {
        if let FilePath::Path(p) = fp {
            authorize_path(&app, &state, &p);
            out.push(p.to_string_lossy().into_owned());
        }
    }
    Ok(out)
}

#[tauri::command]
async fn pick_save_file(
    app: AppHandle,
    state: State<'_, AppState>,
    title: String,
    default_name: String,
    filter_name: String,
    filter_exts: Vec<String>,
) -> Result<Option<String>, String> {
    let app_clone = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let exts_ref: Vec<&str> = filter_exts.iter().map(|s| s.as_str()).collect();
        let mut builder = app_clone.dialog().file().set_title(&title).set_file_name(&default_name);
        if !exts_ref.is_empty() {
            builder = builder.add_filter(&filter_name, &exts_ref);
        }
        builder.blocking_save_file()
    })
    .await
    .map_err(|e| format!("Dialog worker error: {}", e))?;

    if let Some(FilePath::Path(p)) = picked {
        let norm = normalize_path(&p);
        if is_protected_app_path(&app, &norm) {
            return Err("Access denied: cannot overwrite protected app data.".into());
        }
        authorize_path(&app, &state, &p);
        return Ok(Some(p.to_string_lossy().into_owned()));
    }
    Ok(None)
}

#[tauri::command]
async fn open_and_read_file(app: AppHandle, state: State<'_, AppState>, req: ReadRequest) -> Result<FileResponse, String> {
    verify_allowed(&app, &state, &req.file_path)?;
    tauri::async_runtime::spawn_blocking(move || read_file_request(req))
        .await
        .map_err(|e| format!("Worker error: {}", e))?
}

#[tauri::command]
async fn read_file_bytes(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    archive_entry: Option<String>,
    offset: Option<u64>,
    length: Option<u64>,
) -> Result<tauri::ipc::Response, String> {
    verify_allowed(&app, &state, &file_path)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_raw_bytes(&file_path, archive_entry.as_deref(), offset, length)
    })
    .await
    .map_err(|e| format!("Worker error: {}", e))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn read_text_chunk(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    offset: u64,
    length: usize,
    encoding: Option<String>,
) -> Result<TextChunkResponse, String> {
    verify_allowed(&app, &state, &file_path)?;
    let enc = encoding.unwrap_or_else(|| "auto".into());
    tauri::async_runtime::spawn_blocking(move || read_text_slice(&file_path, offset, length, &enc))
        .await
        .map_err(|e| format!("Worker error: {}", e))?
}

#[tauri::command]
async fn compute_file_hashes(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> Result<FileHashesResponse, String> {
    verify_allowed(&app, &state, &file_path)?;
    tauri::async_runtime::spawn_blocking(move || compute_hashes_streaming(&file_path))
        .await
        .map_err(|e| format!("Worker error: {}", e))?
}

#[tauri::command]
async fn read_hex_range(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    archive_entry: Option<String>,
    offset: u64,
    length: usize,
) -> Result<HexSliceResponse, String> {
    verify_allowed(&app, &state, &file_path)?;
    tauri::async_runtime::spawn_blocking(move || {
        read_hex_slice(&file_path, archive_entry.as_deref(), offset, length)
    })
    .await
    .map_err(|e| format!("Worker error: {}", e))?
}

#[tauri::command]
fn save_text_file(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    text: String,
) -> Result<(), String> {
    verify_allowed(&app, &state, &file_path)?;
    fs::write(&file_path, text.as_bytes()).map_err(|e| format!("Failed to save text file: {}", e))
}

#[tauri::command]
fn save_binary_file(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    base64_data: String,
) -> Result<(), String> {
    verify_allowed(&app, &state, &file_path)?;
    let bytes = B64.decode(base64_data).map_err(|e| format!("Invalid base64 data: {}", e))?;
    fs::write(&file_path, bytes).map_err(|e| format!("Failed to save file: {}", e))
}

#[tauri::command]
fn load_file_highlights(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> Result<Vec<TextHighlight>, String> {
    verify_allowed(&app, &state, &file_path)?;
    let store = highlights_store_path(&app)?;
    if !store.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&store).map_err(|e| e.to_string())?;
    let map: HashMap<String, Vec<TextHighlight>> = serde_json::from_str(&raw).unwrap_or_default();
    Ok(map.get(&file_path).cloned().unwrap_or_default())
}

#[tauri::command]
fn save_file_highlights(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    highlights: Vec<TextHighlight>,
) -> Result<(), String> {
    verify_allowed(&app, &state, &file_path)?;
    let store = highlights_store_path(&app)?;
    let mut map: HashMap<String, Vec<TextHighlight>> = if store.exists() {
        fs::read_to_string(&store)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    } else {
        HashMap::new()
    };

    if highlights.is_empty() {
        map.remove(&file_path);
    } else {
        map.insert(file_path, highlights);
    }

    let json = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    fs::write(&store, json).map_err(|e| e.to_string())
}

#[tauri::command]
fn load_file_annotations(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> Result<FileAnnotations, String> {
    verify_allowed(&app, &state, &file_path)?;
    let store = annotations_store_path(&app)?;
    if !store.exists() {
        return Ok(FileAnnotations::default());
    }
    let raw = fs::read_to_string(&store).map_err(|e| e.to_string())?;
    let map: HashMap<String, FileAnnotations> = serde_json::from_str(&raw).unwrap_or_default();
    Ok(map.get(&file_path).cloned().unwrap_or_default())
}

#[tauri::command]
fn save_file_annotations(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    annotations: FileAnnotations,
) -> Result<(), String> {
    verify_allowed(&app, &state, &file_path)?;
    let store = annotations_store_path(&app)?;
    let mut map: HashMap<String, FileAnnotations> = if store.exists() {
        fs::read_to_string(&store)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    } else {
        HashMap::new()
    };

    if annotations.text_notes.is_empty() && annotations.pencil_strokes.is_empty() {
        map.remove(&file_path);
    } else {
        map.insert(file_path, annotations);
    }

    let json = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    fs::write(&store, json).map_err(|e| e.to_string())
}

fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{}", rest));
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

fn validate_html_open_target(path: &Path) -> Result<PathBuf, String> {
    let clean = strip_verbatim_prefix(path);
    let ext = clean
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext != "html" && ext != "htm" {
        return Err("Only .html and .htm files can be opened in the browser.".into());
    }
    if !clean.is_file() {
        return Err("HTML file does not exist on disk.".into());
    }
    Ok(clean)
}

#[tauri::command]
fn reveal_in_folder(app: AppHandle, state: State<'_, AppState>, file_path: String) -> Result<(), String> {
    verify_allowed(&app, &state, &file_path)?;
    if Path::new(&file_path).exists() {
        #[cfg(target_os = "windows")]
        {
            let _ = Command::new("explorer")
                .args(["/select,", &file_path])
                .spawn();
        }
    }
    Ok(())
}

#[tauri::command]
fn open_html_in_browser(app: AppHandle, state: State<'_, AppState>, file_path: String) -> Result<(), String> {
    verify_allowed(&app, &state, &file_path)?;
    let norm = normalize_path(Path::new(&file_path));
    let clean = validate_html_open_target(&norm)?;
    #[cfg(target_os = "windows")]
    {
        let target = clean.to_string_lossy().to_string();
        Command::new("explorer")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {}", e))?;
    }
    Ok(())
}

fn main() {
    let initial = std::env::args()
        .skip(1)
        .find(|a| !a.starts_with('-') && Path::new(a).is_file());

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            initial_file: Mutex::new(initial.clone()),
            allowed_paths: Mutex::new(HashSet::new()),
        })
        .setup(move |app| {
            let state = app.state::<AppState>();
            let mut set = load_persisted_allowed_paths(app.handle());
            if let Some(ref p) = initial {
                let norm = normalize_path(Path::new(p));
                if !is_protected_app_path(app.handle(), &norm) {
                    set.insert(norm);
                }
            }
            if let Ok(mut guard) = state.allowed_paths.lock() {
                *guard = set;
                persist_allowed_paths(app.handle(), &guard);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                let state = window.state::<AppState>();
                for p in paths {
                    authorize_path(window.app_handle(), &state, p);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_initial_file,
            pick_open_files,
            pick_save_file,
            open_and_read_file,
            read_file_bytes,
            read_text_chunk,
            compute_file_hashes,
            read_hex_range,
            save_text_file,
            save_binary_file,
            load_file_highlights,
            save_file_highlights,
            load_file_annotations,
            save_file_annotations,
            reveal_in_folder,
            open_html_in_browser
        ])
        .run(tauri::generate_context!())
        .expect("error while running Omnia");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_path_allowlist_blocks_unauthorized_and_protected() {
        let allowed_file = normalize_path(Path::new("Cargo.toml"));
        let mut set = HashSet::new();
        set.insert(allowed_file.clone());

        assert!(check_path_allowed(&set, None, "Cargo.toml").is_ok());
        assert!(check_path_allowed(&set, None, "src/main.rs").is_err());

        let protected_dir = allowed_file.parent().unwrap().to_path_buf();
        assert!(check_path_allowed(&set, Some(&protected_dir), "Cargo.toml").is_err());
    }

    #[test]
    fn test_validate_html_open_target_enforces_html_extension_and_file() {
        assert!(validate_html_open_target(Path::new("Cargo.toml")).is_err());
        assert!(validate_html_open_target(Path::new("src/main.rs")).is_err());
        assert!(validate_html_open_target(Path::new("does_not_exist_12345.html")).is_err());

        let tmp = std::env::temp_dir().join("ufr_html_target_test.html");
        fs::write(&tmp, "<!doctype html><html><body>ok</body></html>").unwrap();
        let res = validate_html_open_target(&tmp);
        let _ = fs::remove_file(&tmp);
        assert!(res.is_ok());

        let clean = strip_verbatim_prefix(Path::new(r"\\?\C:\Users\test\page.html"));
        assert_eq!(clean, PathBuf::from(r"C:\Users\test\page.html"));
    }
}
