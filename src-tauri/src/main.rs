#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod file_engine;
mod media_msg_engine;
mod parquet_engine;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use file_engine::{
    compute_hashes_streaming, inspect_inline_bytes_request, list_archive_entries_with_password,
    read_archive_entry_with_password_bytes, read_file_request, read_hex_slice, read_log_tail_slice,
    read_raw_bytes, read_text_slice, search_directory_files, ArchiveEntryInfo, FileHashesResponse,
    FileResponse, FolderSearchResponse, HexSliceResponse, LogTailResponse, ReadRequest,
    TextChunkResponse,
};
use media_msg_engine::{
    inspect_media_metadata as inspect_media_meta_inner, parse_msg_file,
    read_encrypted_ooxml_streams, EncryptedOoxmlStreams, MediaMetadataResponse, MsgEmailResponse,
};
use parquet_engine::{inspect_parquet_file, ParquetInspectResponse};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, FilePath};

struct AppState {
    initial_file: Mutex<Option<String>>,
    allowed_paths: Mutex<HashSet<PathBuf>>,
    allowed_folders: Mutex<HashSet<PathBuf>>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct ReadingProgress {
    pub page: Option<usize>,
    pub chapter: Option<usize>,
    pub scroll_top: Option<f64>,
    pub scroll_ratio: Option<f64>,
    pub layout: Option<String>,
    pub updated_at: u64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct BookmarkItem {
    pub id: String,
    pub label: String,
    pub page: Option<usize>,
    pub chapter: Option<usize>,
    pub scroll_top: Option<f64>,
    pub created_at: u64,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct FileReadingState {
    #[serde(default)]
    pub progress: Option<ReadingProgress>,
    #[serde(default)]
    pub bookmarks: Vec<BookmarkItem>,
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
    #[serde(default)]
    hl_annotations: Vec<serde_json::Value>,
    #[serde(default)]
    edited_text: Option<String>,
}

fn file_sha256_store_key(path: &Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > 64 * 1024 * 1024 {
        return None;
    }
    let mut f = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Some(format!("sha256:{:x}", hasher.finalize()))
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
            let _ = write_atomic(&store, json.as_bytes());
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
                    if norm.is_file() && !is_protected_app_path(app, &norm) {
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

fn verify_allowed(app: &AppHandle, state: &State<AppState>, file_path: &str) -> Result<PathBuf, String> {
    let protected = app_data_root(app).ok();
    let guard = state
        .allowed_paths
        .lock()
        .map_err(|_| "Security state lock failed".to_string())?;
    check_path_allowed(&guard, protected.as_deref(), file_path)
}

fn write_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if target.is_dir() {
        return Err("Refusing to overwrite a directory".into());
    }
    let parent = target
        .parent()
        .ok_or_else(|| "Invalid save path: missing parent directory".to_string())?;
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("omnia_save");
    let pid = std::process::id();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = parent.join(format!(".{}.{}.{}.tmp", name, pid, nanos));

    let write_res = (|| -> Result<(), String> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temporary file: {}", e))?;
        f.write_all(bytes)
            .map_err(|e| format!("Failed to write temporary file: {}", e))?;
        f.sync_all()
            .map_err(|e| format!("Failed to flush temporary file: {}", e))?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to finalize saved file: {}", e));
    }
    Ok(())
}

fn write_user_file_atomic(app: &AppHandle, target: &Path, bytes: &[u8]) -> Result<(), String> {
    let norm = normalize_path(target);
    if is_protected_app_path(app, &norm) {
        return Err("Access denied: cannot write into protected application storage.".into());
    }
    write_atomic(&norm, bytes)
}

#[tauri::command]
fn clear_authorized_paths(app: AppHandle, state: State<AppState>) -> Result<(), String> {
    if let Ok(mut guard) = state.allowed_paths.lock() {
        guard.clear();
        persist_allowed_paths(&app, &guard);
    }
    Ok(())
}

fn normalized_store_key(path: &Path) -> String {
    strip_verbatim_prefix(path).to_string_lossy().into_owned()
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
async fn open_and_read_file(app: AppHandle, state: State<'_, AppState>, mut req: ReadRequest) -> Result<FileResponse, String> {
    let canon = verify_allowed(&app, &state, &req.file_path)?;
    req.file_path = canon.to_string_lossy().into_owned();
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
    let canon = verify_allowed(&app, &state, &file_path)?;
    let canon_str = canon.to_string_lossy().into_owned();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_raw_bytes(&canon_str, archive_entry.as_deref(), offset, length)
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
    let canon = verify_allowed(&app, &state, &file_path)?;
    let canon_str = canon.to_string_lossy().into_owned();
    let enc = encoding.unwrap_or_else(|| "auto".into());
    tauri::async_runtime::spawn_blocking(move || read_text_slice(&canon_str, offset, length, &enc))
        .await
        .map_err(|e| format!("Worker error: {}", e))?
}

#[tauri::command]
async fn compute_file_hashes(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> Result<FileHashesResponse, String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let canon_str = canon.to_string_lossy().into_owned();
    tauri::async_runtime::spawn_blocking(move || compute_hashes_streaming(&canon_str))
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
    let canon = verify_allowed(&app, &state, &file_path)?;
    let canon_str = canon.to_string_lossy().into_owned();
    tauri::async_runtime::spawn_blocking(move || {
        read_hex_slice(&canon_str, archive_entry.as_deref(), offset, length)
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
    let canon = verify_allowed(&app, &state, &file_path)?;
    write_user_file_atomic(&app, &canon, text.as_bytes()).map_err(|e| format!("Failed to save text file: {}", e))
}

#[tauri::command]
fn save_binary_file(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    base64_data: String,
) -> Result<(), String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let bytes = B64.decode(base64_data).map_err(|e| format!("Invalid base64 data: {}", e))?;
    write_user_file_atomic(&app, &canon, &bytes).map_err(|e| format!("Failed to save file: {}", e))
}

#[tauri::command]
fn load_file_highlights(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> Result<Vec<TextHighlight>, String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let path_key = normalized_store_key(&canon);
    let sha_key = file_sha256_store_key(&canon);
    let store = highlights_store_path(&app)?;
    if !store.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&store).map_err(|e| e.to_string())?;
    let map: HashMap<String, Vec<TextHighlight>> = serde_json::from_str(&raw).unwrap_or_default();
    Ok(sha_key
        .as_ref()
        .and_then(|sk| map.get(sk))
        .or_else(|| map.get(&path_key))
        .or_else(|| map.get(&file_path))
        .cloned()
        .unwrap_or_default())
}

#[tauri::command]
fn save_file_highlights(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    highlights: Vec<TextHighlight>,
) -> Result<(), String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let path_key = normalized_store_key(&canon);
    let sha_key = file_sha256_store_key(&canon);
    let primary_key = sha_key.clone().unwrap_or_else(|| path_key.clone());
    let store = highlights_store_path(&app)?;
    let mut map: HashMap<String, Vec<TextHighlight>> = if store.exists() {
        fs::read_to_string(&store)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    } else {
        HashMap::new()
    };

    if primary_key != file_path {
        map.remove(&file_path);
    }
    if highlights.is_empty() {
        map.remove(&primary_key);
        map.remove(&path_key);
    } else {
        map.insert(primary_key, highlights.clone());
        map.insert(path_key, highlights);
    }

    let json = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    write_atomic(&store, json.as_bytes())
}

#[tauri::command]
fn load_file_annotations(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> Result<FileAnnotations, String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let path_key = normalized_store_key(&canon);
    let sha_key = file_sha256_store_key(&canon);
    let store = annotations_store_path(&app)?;
    if !store.exists() {
        return Ok(FileAnnotations::default());
    }
    let raw = fs::read_to_string(&store).map_err(|e| e.to_string())?;
    let map: HashMap<String, FileAnnotations> = serde_json::from_str(&raw).unwrap_or_default();
    Ok(sha_key
        .as_ref()
        .and_then(|sk| map.get(sk))
        .or_else(|| map.get(&path_key))
        .or_else(|| map.get(&file_path))
        .cloned()
        .unwrap_or_default())
}

#[tauri::command]
fn save_file_annotations(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    annotations: FileAnnotations,
) -> Result<(), String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let path_key = normalized_store_key(&canon);
    let sha_key = file_sha256_store_key(&canon);
    let primary_key = sha_key.clone().unwrap_or_else(|| path_key.clone());
    let store = annotations_store_path(&app)?;
    let mut map: HashMap<String, FileAnnotations> = if store.exists() {
        fs::read_to_string(&store)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    } else {
        HashMap::new()
    };

    if primary_key != file_path {
        map.remove(&file_path);
    }
    let is_empty = annotations.text_notes.is_empty()
        && annotations.pencil_strokes.is_empty()
        && annotations.hl_annotations.is_empty()
        && annotations.edited_text.is_none();
    if is_empty {
        map.remove(&primary_key);
        map.remove(&path_key);
    } else {
        map.insert(primary_key, annotations.clone());
        map.insert(path_key, annotations);
    }

    let json = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    write_atomic(&store, json.as_bytes())
}

#[tauri::command]
async fn read_archive_entry_with_password(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    archive_entry: String,
    password: String,
) -> Result<tauri::ipc::Response, String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let canon_str = canon.to_string_lossy().into_owned();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_archive_entry_with_password_bytes(&canon_str, &archive_entry, &password)
    })
    .await
    .map_err(|e| format!("Worker error: {}", e))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn list_encrypted_archive_entries(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    password: String,
) -> Result<Vec<ArchiveEntryInfo>, String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let canon_str = canon.to_string_lossy().into_owned();
    tauri::async_runtime::spawn_blocking(move || {
        list_archive_entries_with_password(&canon_str, &password)
    })
    .await
    .map_err(|e| format!("Worker error: {}", e))?
}

#[tauri::command]
async fn read_encrypted_ooxml(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> Result<EncryptedOoxmlStreams, String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let canon_str = canon.to_string_lossy().into_owned();
    tauri::async_runtime::spawn_blocking(move || read_encrypted_ooxml_streams(&canon_str))
        .await
        .map_err(|e| format!("Worker error: {}", e))?
}

#[tauri::command]
async fn inspect_media_metadata(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> Result<MediaMetadataResponse, String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let canon_str = canon.to_string_lossy().into_owned();
    tauri::async_runtime::spawn_blocking(move || inspect_media_meta_inner(&canon_str))
        .await
        .map_err(|e| format!("Worker error: {}", e))?
}

#[tauri::command]
async fn parse_msg_email(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> Result<MsgEmailResponse, String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let canon_str = canon.to_string_lossy().into_owned();
    tauri::async_runtime::spawn_blocking(move || parse_msg_file(&canon_str))
        .await
        .map_err(|e| format!("Worker error: {}", e))?
}

#[tauri::command]
async fn read_inline_bytes(
    file_name: String,
    base64_data: String,
    mode: Option<String>,
    encoding: Option<String>,
) -> Result<FileResponse, String> {
    let bytes = B64.decode(base64_data).map_err(|e| format!("Invalid base64 data: {}", e))?;
    tauri::async_runtime::spawn_blocking(move || {
        inspect_inline_bytes_request(file_name, &bytes, mode.as_deref(), encoding.as_deref())
    })
    .await
    .map_err(|e| format!("Worker error: {}", e))?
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

fn is_allowed_webview_navigation(url: &tauri::Url) -> bool {
    let scheme = url.scheme();
    if scheme == "tauri" || scheme == "about" || scheme == "blob" {
        return true;
    }
    if (scheme == "http" || scheme == "https") && url.host_str() == Some("tauri.localhost") {
        return true;
    }
    if cfg!(dev) && scheme == "http" && url.host_str() == Some("localhost") {
        return true;
    }
    false
}

fn validate_external_http_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c < ' ') {
        return Err("Invalid external URL.".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("Blocked URL: only http:// and https:// links can be opened externally.".into());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let safe_url = validate_external_http_url(&url)?;
    #[cfg(target_os = "windows")]
    {
        Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &safe_url])
            .spawn()
            .map_err(|e| format!("Failed to open browser: {}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
async fn read_gltf_sibling_asset(
    app: AppHandle,
    state: State<'_, AppState>,
    model_path: String,
    rel_uri: String,
) -> Result<tauri::ipc::Response, String> {
    let model_canon = verify_allowed(&app, &state, &model_path)?;
    let model_dir = model_canon
        .parent()
        .ok_or_else(|| "Model file has no parent directory.".to_string())?
        .to_path_buf();

    let in_authorized_folder = state
        .allowed_folders
        .lock()
        .map_err(|_| "Security state lock failed".to_string())?
        .iter()
        .any(|folder| model_canon.starts_with(folder));
    if !in_authorized_folder {
        return Err("External glTF sibling assets require opening the model from an authorized local folder.".into());
    }

    let trimmed = rel_uri.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| c < ' ')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.starts_with('/')
    {
        return Err("Blocked unsafe glTF sibling asset URI.".into());
    }
    let rel_clean = trimmed.split('?').next().unwrap_or(trimmed).split('#').next().unwrap_or(trimmed);
    let mut candidate = model_dir.clone();
    for seg in rel_clean.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("Blocked directory traversal in glTF asset URI.".into());
        }
        candidate.push(seg);
    }

    let asset_canon = normalize_path(&candidate);
    if is_protected_app_path(&app, &asset_canon) || !asset_canon.starts_with(&model_dir) || !asset_canon.is_file() {
        return Err("Blocked glTF asset outside the model directory.".into());
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let meta = fs::metadata(&asset_canon).map_err(|e| e.to_string())?;
        if meta.len() > 64 * 1024 * 1024 {
            return Err("glTF sibling asset exceeds 64 MB limit.".into());
        }
        fs::read(&asset_canon).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Worker error: {}", e))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
fn reveal_in_folder(app: AppHandle, state: State<'_, AppState>, file_path: String) -> Result<(), String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let clean = strip_verbatim_prefix(&canon);
    if clean.exists() {
        #[cfg(target_os = "windows")]
        {
            let _ = Command::new("explorer")
                .args(["/select,", &clean.to_string_lossy()])
                .spawn();
        }
        #[cfg(target_os = "macos")]
        {
            let _ = Command::new("open")
                .args(["-R", &clean.to_string_lossy()])
                .spawn();
        }
        #[cfg(target_os = "linux")]
        {
            let uri = format!("file://{}", clean.to_string_lossy());
            let dbus_ok = Command::new("dbus-send")
                .args([
                    "--session",
                    "--dest=org.freedesktop.FileManager1",
                    "--type=method_call",
                    "/org/freedesktop/FileManager1",
                    "org.freedesktop.FileManager1.ShowItems",
                    &format!("array:string:{}", uri),
                    "string:",
                ])
                .spawn()
                .is_ok();
            if !dbus_ok {
                if let Some(parent) = clean.parent() {
                    let _ = Command::new("xdg-open").arg(parent).spawn();
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn open_html_in_browser(app: AppHandle, state: State<'_, AppState>, file_path: String) -> Result<(), String> {
    let norm = verify_allowed(&app, &state, &file_path)?;
    let clean = validate_html_open_target(&norm)?;
    #[cfg(target_os = "windows")]
    {
        let target = clean.to_string_lossy().to_string();
        Command::new("explorer")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&clean)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(&clean)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {}", e))?;
    }
    Ok(())
}

fn reading_state_store_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_root(app)?.join("reading_state.json"))
}

#[tauri::command]
async fn inspect_parquet(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> Result<ParquetInspectResponse, String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let canon_str = canon.to_string_lossy().into_owned();
    tauri::async_runtime::spawn_blocking(move || inspect_parquet_file(&canon_str))
        .await
        .map_err(|e| format!("Worker error: {}", e))?
}

#[tauri::command]
async fn read_log_tail(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    offset: u64,
    encoding: Option<String>,
) -> Result<LogTailResponse, String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let canon_str = canon.to_string_lossy().into_owned();
    let enc = encoding.unwrap_or_else(|| "auto".into());
    tauri::async_runtime::spawn_blocking(move || read_log_tail_slice(&canon_str, offset, &enc))
        .await
        .map_err(|e| format!("Worker error: {}", e))?
}

#[tauri::command]
fn load_reading_state(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> Result<FileReadingState, String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let key = normalized_store_key(&canon);
    let store = reading_state_store_path(&app)?;
    if !store.exists() {
        return Ok(FileReadingState::default());
    }
    let raw = fs::read_to_string(&store).map_err(|e| e.to_string())?;
    let map: HashMap<String, FileReadingState> = serde_json::from_str(&raw).unwrap_or_default();
    Ok(map.get(&key).cloned().unwrap_or_default())
}

#[tauri::command]
fn save_reading_progress(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    progress: ReadingProgress,
) -> Result<(), String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let key = normalized_store_key(&canon);
    let store = reading_state_store_path(&app)?;
    let mut map: HashMap<String, FileReadingState> = if store.exists() {
        fs::read_to_string(&store)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    } else {
        HashMap::new()
    };
    let entry = map.entry(key).or_default();
    entry.progress = Some(progress);
    let json = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    write_atomic(&store, json.as_bytes())
}

#[tauri::command]
fn save_bookmarks(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    bookmarks: Vec<BookmarkItem>,
) -> Result<(), String> {
    let canon = verify_allowed(&app, &state, &file_path)?;
    let key = normalized_store_key(&canon);
    let store = reading_state_store_path(&app)?;
    let mut map: HashMap<String, FileReadingState> = if store.exists() {
        fs::read_to_string(&store)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    } else {
        HashMap::new()
    };
    let entry = map.entry(key.clone()).or_default();
    entry.bookmarks = bookmarks;
    if entry.progress.is_none() && entry.bookmarks.is_empty() {
        map.remove(&key);
    }
    let json = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    write_atomic(&store, json.as_bytes())
}

#[tauri::command]
async fn pick_open_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    title: String,
) -> Result<Option<String>, String> {
    let app_clone = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app_clone.dialog().file().set_title(&title).blocking_pick_folder()
    })
    .await
    .map_err(|e| format!("Dialog worker error: {}", e))?;

    if let Some(FilePath::Path(p)) = picked {
        let norm = normalize_path(&p);
        if is_protected_app_path(&app, &norm) {
            return Err("Access denied: protected application storage folder.".into());
        }
        if let Ok(mut guard) = state.allowed_folders.lock() {
            guard.insert(norm.clone());
        }
        return Ok(Some(norm.to_string_lossy().into_owned()));
    }
    Ok(None)
}

#[tauri::command]
async fn search_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_path: String,
    query: String,
    case_sensitive: bool,
    max_results: Option<usize>,
) -> Result<FolderSearchResponse, String> {
    let norm = normalize_path(Path::new(&folder_path));
    if is_protected_app_path(&app, &norm) {
        return Err("Access denied: protected application storage folder.".into());
    }
    let allowed = state
        .allowed_folders
        .lock()
        .map_err(|_| "Security state lock failed".to_string())?
        .contains(&norm);
    if !allowed {
        return Err("Access denied: folder was not selected through a user dialog.".into());
    }
    let cap = max_results.unwrap_or(250);
    tauri::async_runtime::spawn_blocking(move || {
        search_directory_files(&norm, &query, case_sensitive, cap)
    })
    .await
    .map_err(|e| format!("Worker error: {}", e))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FolderEntry {
    name: String,
    path: String,
    is_dir: bool,
    size: u64,
}

#[tauri::command]
fn list_folder_files(
    app: AppHandle,
    state: State<'_, AppState>,
    root_folder: String,
    sub_folder: Option<String>,
) -> Result<Vec<FolderEntry>, String> {
    let root_norm = normalize_path(Path::new(&root_folder));
    let target_norm = match sub_folder {
        Some(ref sub) if !sub.is_empty() => normalize_path(Path::new(sub)),
        _ => root_norm.clone(),
    };
    if is_protected_app_path(&app, &root_norm) || is_protected_app_path(&app, &target_norm) {
        return Err("Access denied: protected application storage path.".into());
    }
    let allowed = state
        .allowed_folders
        .lock()
        .map_err(|_| "Security state lock failed".to_string())?
        .contains(&root_norm);
    if !allowed || !target_norm.starts_with(&root_norm) || !target_norm.is_dir() {
        return Err("Access denied: folder is not authorized.".into());
    }
    let mut entries = Vec::new();
    let rd = std::fs::read_dir(&target_norm).map_err(|e| format!("Unable to read folder: {}", e))?;
    for item in rd.flatten() {
        if entries.len() >= 500 {
            break;
        }
        let path = item.path();
        if let Ok(meta) = std::fs::symlink_metadata(&path) {
            if meta.file_type().is_symlink() {
                continue;
            }
            let is_dir = meta.is_dir();
            let name = item.file_name().to_string_lossy().into_owned();
            entries.push(FolderEntry {
                name,
                path: path.to_string_lossy().into_owned(),
                is_dir,
                size: if is_dir { 0 } else { meta.len() },
            });
        }
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(entries)
}

#[tauri::command]
fn authorize_folder_match(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_path: String,
    file_path: String,
) -> Result<String, String> {
    let folder_norm = normalize_path(Path::new(&folder_path));
    let file_norm = normalize_path(Path::new(&file_path));
    if is_protected_app_path(&app, &folder_norm) || is_protected_app_path(&app, &file_norm) {
        return Err("Access denied: protected application storage path.".into());
    }
    let folder_allowed = state
        .allowed_folders
        .lock()
        .map_err(|_| "Security state lock failed".to_string())?
        .contains(&folder_norm);
    if !folder_allowed {
        return Err("Access denied: folder is not authorized.".into());
    }
    if !file_norm.starts_with(&folder_norm) || !file_norm.is_file() {
        return Err("Access denied: file is outside the selected folder.".into());
    }
    authorize_path(&app, &state, &file_norm);
    Ok(file_norm.to_string_lossy().into_owned())
}

fn main() {
    let initial = std::env::args()
        .skip(1)
        .find(|a| !a.starts_with('-') && Path::new(a).is_file());

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("omnia-nav-guard")
                .on_navigation(|_webview, url| is_allowed_webview_navigation(url))
                .build(),
        )
        .manage(AppState {
            initial_file: Mutex::new(initial.clone()),
            allowed_paths: Mutex::new(HashSet::new()),
            allowed_folders: Mutex::new(HashSet::new()),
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
            open_html_in_browser,
            clear_authorized_paths,
            inspect_parquet,
            read_log_tail,
            load_reading_state,
            save_reading_progress,
            save_bookmarks,
            pick_open_folder,
            list_folder_files,
            search_folder,
            authorize_folder_match,
            read_archive_entry_with_password,
            list_encrypted_archive_entries,
            read_encrypted_ooxml,
            inspect_media_metadata,
            parse_msg_email,
            read_inline_bytes,
            open_external_url,
            read_gltf_sibling_asset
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

    #[test]
    fn test_write_atomic_replaces_content() {
        let tmp = std::env::temp_dir().join("omnia_atomic_write_test.txt");
        write_atomic(&tmp, b"first").unwrap();
        assert_eq!(fs::read(&tmp).unwrap(), b"first");
        write_atomic(&tmp, b"second").unwrap();
        assert_eq!(fs::read(&tmp).unwrap(), b"second");
        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn test_navigation_and_external_url_guards() {
        assert!(is_allowed_webview_navigation(&tauri::Url::parse("tauri://localhost/index.html").unwrap()));
        assert!(is_allowed_webview_navigation(&tauri::Url::parse("about:srcdoc").unwrap()));
        assert!(is_allowed_webview_navigation(&tauri::Url::parse("https://tauri.localhost/index.html").unwrap()));
        assert!(!is_allowed_webview_navigation(&tauri::Url::parse("https://evil.example/phish").unwrap()));
        assert!(!is_allowed_webview_navigation(&tauri::Url::parse("file:///etc/passwd").unwrap()));

        assert!(validate_external_http_url("https://example.com/docs").is_ok());
        assert!(validate_external_http_url("http://example.com").is_ok());
        assert!(validate_external_http_url("javascript:alert(1)").is_err());
        assert!(validate_external_http_url("file:///etc/passwd").is_err());
        assert!(validate_external_http_url("vbscript:msgbox(1)").is_err());
    }
}
