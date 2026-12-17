use flate2::read::GzDecoder;
use md5::Md5;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::UNIX_EPOCH;
use zip::ZipArchive;

const MAX_TEXT_INLINE_BYTES: u64 = 4 * 1024 * 1024;    // 4 MB full inline text
const TEXT_CHUNK_BYTES: usize = 256 * 1024;            // 256 KB fast chunk for huge text/logs
const MAX_CONTAINER_BYTES: u64 = 256 * 1024 * 1024;    // 256 MB max for DOCX/XLSX/SQLite
const MAX_DECOMPRESS_BYTES: u64 = 128 * 1024 * 1024;   // 128 MB decompression bomb cap
const MAX_ZIP_ENTRIES: usize = 15_000;
const HEADER_PROBE_BYTES: usize = 64 * 1024;           // 64 KB fast header probe
const LARGE_SAMPLE_BYTES: usize = 256 * 1024;          // 256 KB fast sample for strings mode

fn read_bounded<R: Read>(reader: R, limit: u64) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut limited = reader.take(limit + 1);
    limited.read_to_end(&mut out).map_err(|e| format!("Read/decompression failed: {}", e))?;
    if (out.len() as u64) > limit {
        return Err(format!("Decompressed data exceeds safety limit ({} MB)", limit / (1024 * 1024)));
    }
    Ok(out)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MagicInfo {
    pub kind: String,
    pub label: String,
    pub mime: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedString {
    pub offset: usize,
    pub encoding: String,
    pub text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveEntryInfo {
    pub path: String,
    pub name: String,
    pub dir: bool,
    pub uncompressed_size: u64,
    pub compressed_size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    pub name: String,
    pub path: String,
    pub extension: String,
    pub size: u64,
    pub modified: Option<String>,
    pub created: Option<String>,
    pub magic_label: Option<String>,
    pub mime: Option<String>,
    pub sha256: Option<String>,
    pub md5: Option<String>,
    pub partial_read: bool,
    pub sample_size: Option<usize>,
    pub chunk_offset: u64,
    pub archive_parent: Option<String>,
    pub archive_entry: Option<String>,
    pub encrypted: bool,
    pub encryption_kind: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileResponse {
    pub meta: FileMeta,
    pub kind: String,
    pub format_label: String,
    pub detected_encoding: Option<String>,
    pub text: Option<String>,
    pub entries: Option<Vec<ArchiveEntryInfo>>,
    pub strings: Option<Vec<ExtractedString>>,
    pub strings_truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HexSliceResponse {
    pub total_size: u64,
    pub offset: u64,
    pub bytes: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextChunkResponse {
    pub total_size: u64,
    pub offset: u64,
    pub bytes_read: usize,
    pub text: String,
    pub detected_encoding: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHashesResponse {
    pub md5: String,
    pub sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadRequest {
    pub file_path: String,
    pub mode: Option<String>,
    pub encoding: Option<String>,
    pub archive_entry: Option<String>,
}

fn format_system_time(st: std::io::Result<std::time::SystemTime>) -> Option<String> {
    st.ok().and_then(|t| {
        let secs = t.duration_since(UNIX_EPOCH).ok()?.as_secs();
        Some(format!("{} (epoch s)", secs))
    })
}

pub fn detect_magic(buf: &[u8]) -> Option<MagicInfo> {
    if buf.is_empty() {
        return Some(MagicInfo {
            kind: "empty".into(),
            label: "Empty File (0 bytes)".into(),
            mime: "inode/x-empty".into(),
        });
    }

    if buf.len() >= 12 && &buf[0..4] == b"RIFF" && &buf[8..12] == b"WEBP" {
        return Some(MagicInfo {
            kind: "image".into(),
            label: "WebP Image".into(),
            mime: "image/webp".into(),
        });
    }

    if buf.len() >= 12 && &buf[0..4] == b"RIFF" && &buf[8..12] == b"WAVE" {
        return Some(MagicInfo {
            kind: "audio".into(),
            label: "WAV Audio".into(),
            mime: "audio/wav".into(),
        });
    }

    if buf.len() >= 12 && &buf[4..8] == b"ftyp" {
        let brand = &buf[8..12];
        if brand == b"avif" || brand == b"avis" {
            return Some(MagicInfo {
                kind: "image".into(),
                label: "AVIF Image".into(),
                mime: "image/avif".into(),
            });
        }
        if brand == b"M4A " || brand == b"M4B " {
            return Some(MagicInfo {
                kind: "audio".into(),
                label: "M4A Audio".into(),
                mime: "audio/mp4".into(),
            });
        }
        return Some(MagicInfo {
            kind: "video".into(),
            label: "MP4 / QuickTime Video".into(),
            mime: "video/mp4".into(),
        });
    }

    let sigs: &[(&[u8], &str, &str, &str)] = &[
        (b"%PDF-", "pdf", "PDF Document", "application/pdf"),
        (&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], "image", "PNG Image", "image/png"),
        (&[0xFF, 0xD8, 0xFF], "image", "JPEG Image", "image/jpeg"),
        (b"GIF8", "image", "GIF Image", "image/gif"),
        (b"BM", "image", "BMP Image", "image/bmp"),
        (&[0x00, 0x00, 0x01, 0x00], "image", "Windows Icon (ICO)", "image/x-icon"),
        (b"fLaC", "audio", "FLAC Lossless Audio", "audio/flac"),
        (b"ID3", "audio", "MP3 Audio", "audio/mpeg"),
        (&[0xFF, 0xFB], "audio", "MP3 Audio", "audio/mpeg"),
        (b"OggS", "audio", "Ogg Audio / Media", "audio/ogg"),
        (&[0x1A, 0x45, 0xDF, 0xA3], "video", "Matroska / WebM Video", "video/webm"),
        (b"OTTO", "font", "OpenType Font (.otf)", "font/otf"),
        (b"wOFF", "font", "WOFF Font", "font/woff"),
        (b"wOF2", "font", "WOFF2 Font", "font/woff2"),
        (&[0x00, 0x01, 0x00, 0x00], "font", "TrueType Font (.ttf)", "font/ttf"),
        (b"glTF", "model3d", "Binary glTF 3D Model (.glb)", "model/gltf-binary"),
        (&[0x49, 0x49, 0x2A, 0x00], "binary", "TIFF Image (LE)", "image/tiff"),
        (&[0x4D, 0x4D, 0x00, 0x2A], "binary", "TIFF Image (BE)", "image/tiff"),
        (b"SQLite format 3\0", "sqlite", "SQLite 3 Database", "application/x-sqlite3"),
        (b"PAR1", "parquet", "Apache Parquet Columnar File", "application/vnd.apache.parquet"),
        (&[0x50, 0x4B, 0x03, 0x04], "zip", "ZIP / OpenXML Archive", "application/zip"),
        (&[0x50, 0x4B, 0x05, 0x06], "zip", "Empty ZIP Archive", "application/zip"),
        (&[0x1F, 0x8B, 0x08], "gzip", "GZIP Compressed Data", "application/gzip"),
        (&[0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C], "7z", "7-Zip Archive", "application/x-7z-compressed"),
        (&[0x52, 0x61, 0x72, 0x21, 0x1A, 0x07], "rar", "RAR Archive", "application/vnd.rar"),
        (&[0x4D, 0x5A], "binary", "Windows Executable / DLL (PE)", "application/vnd.microsoft.portable-executable"),
        (&[0x7F, 0x45, 0x4C, 0x46], "binary", "Linux/UNIX ELF Binary", "application/x-elf"),
        (b"{\\rtf", "rtf", "Rich Text Format (RTF)", "application/rtf"),
        (&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1], "ole2", "Microsoft Compound Document (DOC/XLS/PPT)", "application/x-ole-storage"),
    ];

    for (bytes, kind, label, mime) in sigs {
        if buf.starts_with(bytes) {
            return Some(MagicInfo {
                kind: (*kind).into(),
                label: (*label).into(),
                mime: (*mime).into(),
            });
        }
    }

    if buf.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return Some(MagicInfo {
            kind: "text".into(),
            label: "UTF-8 Text (BOM)".into(),
            mime: "text/plain".into(),
        });
    }
    if buf.starts_with(&[0xFF, 0xFE]) {
        return Some(MagicInfo {
            kind: "text".into(),
            label: "UTF-16 LE Text".into(),
            mime: "text/plain".into(),
        });
    }
    if buf.starts_with(&[0xFE, 0xFF]) {
        return Some(MagicInfo {
            kind: "text".into(),
            label: "UTF-16 BE Text".into(),
            mime: "text/plain".into(),
        });
    }

    None
}

fn detect_text_heuristic(buf: &[u8]) -> (bool, &'static str) {
    if buf.is_empty() {
        return (true, "utf8");
    }
    let sample_len = buf.len().min(16384);
    let sample = &buf[..sample_len];

    let mut even_nulls = 0usize;
    let mut odd_nulls = 0usize;
    let mut total_nulls = 0usize;
    for (i, &b) in sample.iter().enumerate() {
        if b == 0 {
            total_nulls += 1;
            if i % 2 == 0 {
                even_nulls += 1;
            } else {
                odd_nulls += 1;
            }
        }
    }

    if sample_len >= 8 && total_nulls > sample_len * 15 / 100 {
        if odd_nulls > even_nulls * 4 && even_nulls < sample_len * 5 / 100 {
            return (true, "utf16le");
        }
        if even_nulls > odd_nulls * 4 && odd_nulls < sample_len * 5 / 100 {
            return (true, "utf16be");
        }
        return (false, "binary");
    }

    if total_nulls > 0 {
        return (false, "binary");
    }

    let control_bytes = sample
        .iter()
        .filter(|&&b| b < 0x20 && b != b'\t' && b != b'\n' && b != b'\r' && b != 0x0C)
        .count();

    if control_bytes * 100 > sample_len * 3 {
        return (false, "binary");
    }

    if std::str::from_utf8(sample).is_ok() {
        (true, "utf8")
    } else {
        (true, "win1252")
    }
}

fn decode_buffer(buf: &[u8], enc_req: &str) -> (String, String) {
    use encoding_rs::{Encoding, UTF_16BE, UTF_16LE, UTF_8, WINDOWS_1252};
    let enc_name = if enc_req != "auto" {
        enc_req
    } else if buf.starts_with(&[0xEF, 0xBB, 0xBF]) {
        "utf8"
    } else if buf.starts_with(&[0xFF, 0xFE]) {
        "utf16le"
    } else if buf.starts_with(&[0xFE, 0xFF]) {
        "utf16be"
    } else {
        let (_, guessed) = detect_text_heuristic(buf);
        if guessed == "binary" { "utf8" } else { guessed }
    };

    let (slice, enc): (&[u8], &'static Encoding) = match enc_name {
        "utf16le" => (buf.strip_prefix(&[0xFF, 0xFE]).unwrap_or(buf), UTF_16LE),
        "utf16be" => (buf.strip_prefix(&[0xFE, 0xFF]).unwrap_or(buf), UTF_16BE),
        "win1252" | "latin1" => (buf, WINDOWS_1252),
        _ => (buf.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(buf), UTF_8),
    };

    let (cow, _, _) = enc.decode(slice);
    (cow.into_owned(), enc_name.to_string())
}

pub fn extract_readable_strings(buf: &[u8], min_len: usize, max_strings: usize) -> (Vec<ExtractedString>, bool) {
    let mut out = Vec::new();
    let mut current: Vec<u8> = Vec::new();
    let mut start = 0usize;

    for (i, &b) in buf.iter().enumerate() {
        if (0x20..=0x7E).contains(&b) || b == b'\t' {
            if current.is_empty() {
                start = i;
            }
            current.push(b);
        } else {
            if current.len() >= min_len {
                out.push(ExtractedString {
                    offset: start,
                    encoding: "ASCII".into(),
                    text: String::from_utf8_lossy(&current).into_owned(),
                });
                if out.len() >= max_strings {
                    return (out, true);
                }
            }
            current.clear();
        }
    }
    if current.len() >= min_len && out.len() < max_strings {
        out.push(ExtractedString {
            offset: start,
            encoding: "ASCII".into(),
            text: String::from_utf8_lossy(&current).into_owned(),
        });
    }

    if out.len() < max_strings {
        let mut u16_chars: Vec<u8> = Vec::new();
        let mut u_start = 0usize;
        let mut i = 0usize;
        while i + 1 < buf.len() {
            let lo = buf[i];
            let hi = buf[i + 1];
            if hi == 0 && (0x20..=0x7E).contains(&lo) {
                if u16_chars.is_empty() {
                    u_start = i;
                }
                u16_chars.push(lo);
            } else {
                if u16_chars.len() >= min_len {
                    out.push(ExtractedString {
                        offset: u_start,
                        encoding: "UTF-16LE".into(),
                        text: String::from_utf8_lossy(&u16_chars).into_owned(),
                    });
                    if out.len() >= max_strings {
                        return (out, true);
                    }
                }
                u16_chars.clear();
            }
            i += 2;
        }
    }

    out.sort_by_key(|s| s.offset);
    (out, false)
}

fn is_code_ext(ext: &str) -> bool {
    matches!(
        ext,
        ".txt" | ".log" | ".md" | ".markdown" | ".json" | ".jsonl" | ".ndjson" | ".xml"
            | ".yaml" | ".yml" | ".ini" | ".cfg" | ".conf" | ".toml" | ".env"
            | ".properties" | ".csv" | ".tsv" | ".js" | ".mjs" | ".cjs" | ".jsx"
            | ".ts" | ".tsx" | ".py" | ".pyw" | ".rb" | ".php" | ".java" | ".kt"
            | ".kts" | ".scala" | ".c" | ".h" | ".cpp" | ".hpp" | ".cc" | ".cs"
            | ".go" | ".rs" | ".swift" | ".dart" | ".lua" | ".r" | ".pl" | ".sh"
            | ".bash" | ".zsh" | ".ps1" | ".psm1" | ".bat" | ".cmd" | ".sql"
            | ".graphql" | ".gql" | ".html" | ".htm" | ".css" | ".scss" | ".sass"
            | ".less" | ".vue" | ".svelte" | ".dockerfile" | ".gitignore"
            | ".gitattributes" | ".editorconfig" | ".lock" | ".reg" | ".inf"
            | ".srt" | ".vtt" | ".tex" | ".bib" | ".eml" | ".ics" | ".vcf"
    )
}

fn is_known_text_name(base_lower: &str) -> bool {
    matches!(
        base_lower,
        "makefile" | "dockerfile" | "readme" | "license" | "changelog" | "procfile" | "gemfile" | "rakefile"
    )
}

fn is_image_ext(ext: &str) -> bool {
    matches!(ext, ".png" | ".jpg" | ".jpeg" | ".gif" | ".webp" | ".bmp" | ".ico" | ".avif")
}
fn is_svg_ext(ext: &str) -> bool {
    ext == ".svg"
}
fn is_video_ext(ext: &str) -> bool {
    matches!(ext, ".mp4" | ".m4v" | ".mkv" | ".webm" | ".mov")
}
fn is_audio_ext(ext: &str) -> bool {
    matches!(ext, ".mp3" | ".flac" | ".wav" | ".ogg" | ".oga" | ".aac" | ".m4a" | ".opus")
}
fn is_font_ext(ext: &str) -> bool {
    matches!(ext, ".ttf" | ".otf" | ".woff" | ".woff2")
}
fn is_model3d_ext(ext: &str) -> bool {
    matches!(ext, ".obj" | ".stl" | ".gltf" | ".glb")
}
fn is_email_ext(ext: &str) -> bool {
    matches!(ext, ".eml" | ".mbox")
}
fn is_spreadsheet_ext(ext: &str) -> bool {
    matches!(ext, ".xlsx" | ".xls" | ".xlsm" | ".xlsb" | ".ods" | ".csv" | ".tsv")
}
fn is_pure_archive_ext(ext: &str) -> bool {
    matches!(ext, ".zip" | ".cbz" | ".jar" | ".apk" | ".nupkg" | ".whl" | ".xpi" | ".war" | ".ear")
}
fn is_comic_archive_ext(ext: &str) -> bool {
    ext == ".cbz" || ext == ".cbr"
}
fn is_external_archive_ext(ext: &str) -> bool {
    matches!(ext, ".7z" | ".rar" | ".cbr")
}
fn validate_archive_entry_name(entry_name: &str) -> Result<(), String> {
    if entry_name.is_empty()
        || entry_name.chars().any(|c| c < ' ')
        || entry_name.contains('\\')
        || entry_name.starts_with('/')
    {
        return Err("Invalid or unsafe archive entry path.".into());
    }
    if Path::new(entry_name).components().any(|c| {
        matches!(
            c,
            std::path::Component::ParentDir
                | std::path::Component::RootDir
                | std::path::Component::Prefix(_)
        )
    }) {
        return Err("Blocked archive entry containing directory traversal or absolute root.".into());
    }
    Ok(())
}
fn is_office_container_ext(ext: &str) -> bool {
    matches!(ext, ".docx" | ".pptx" | ".odt" | ".odp" | ".epub")
}

fn parse_7z_slt_entries(stdout: &str) -> (Vec<ArchiveEntryInfo>, bool) {
    let mut entries = Vec::new();
    let mut cur_path: Option<String> = None;
    let mut cur_size = 0u64;
    let mut cur_packed = 0u64;
    let mut cur_dir = false;
    let mut any_encrypted = false;
    let flush = |entries: &mut Vec<ArchiveEntryInfo>,
                 cur_path: &mut Option<String>,
                 cur_size: &mut u64,
                 cur_packed: &mut u64,
                 cur_dir: &mut bool| {
        if let Some(p) = cur_path.take() {
            if entries.len() < MAX_ZIP_ENTRIES {
                let norm = p.replace('\\', "/");
                let name = Path::new(norm.trim_end_matches('/'))
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| norm.clone());
                entries.push(ArchiveEntryInfo {
                    path: norm,
                    name,
                    dir: *cur_dir,
                    uncompressed_size: *cur_size,
                    compressed_size: *cur_packed,
                });
            }
        }
        *cur_size = 0;
        *cur_packed = 0;
        *cur_dir = false;
    };

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            flush(&mut entries, &mut cur_path, &mut cur_size, &mut cur_packed, &mut cur_dir);
            continue;
        }
        if let Some(v) = trimmed.strip_prefix("Path = ") {
            flush(&mut entries, &mut cur_path, &mut cur_size, &mut cur_packed, &mut cur_dir);
            cur_path = Some(v.to_string());
        } else if let Some(v) = trimmed.strip_prefix("Size = ") {
            cur_size = v.parse::<u64>().unwrap_or(0);
        } else if let Some(v) = trimmed.strip_prefix("Packed Size = ") {
            cur_packed = v.parse::<u64>().unwrap_or(0);
        } else if let Some(v) = trimmed.strip_prefix("Folder = ") {
            cur_dir = v == "+";
        } else if let Some(v) = trimmed.strip_prefix("Encrypted = ") {
            if v == "+" {
                any_encrypted = true;
            }
        } else if let Some(v) = trimmed.strip_prefix("Attributes = ") {
            if v.starts_with('D') {
                cur_dir = true;
            }
        }
    }
    flush(&mut entries, &mut cur_path, &mut cur_size, &mut cur_packed, &mut cur_dir);
    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then(a.path.cmp(&b.path)));
    (entries, any_encrypted)
}

fn is_7z_archive(path: &Path) -> bool {
    if path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("7z"))
        .unwrap_or(false)
    {
        return true;
    }
    if let Ok(mut f) = File::open(path) {
        let mut sig = [0u8; 6];
        if f.read_exact(&mut sig).is_ok() {
            return sig == [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C];
        }
    }
    false
}

fn list_7z_entries_native(archive_path: &Path, password: Option<&str>) -> Result<(Vec<ArchiveEntryInfo>, bool), String> {
    let pw = match password {
        Some(p) => sevenz_rust::Password::from(p),
        None => sevenz_rust::Password::empty(),
    };
    let reader = match sevenz_rust::SevenZReader::open(archive_path, pw) {
        Ok(r) => r,
        Err(sevenz_rust::Error::PasswordRequired) | Err(sevenz_rust::Error::MaybeBadPassword(_)) => {
            if password.is_none() {
                return Ok((Vec::new(), true));
            }
            return Err("Incorrect 7-Zip archive password.".into());
        }
        Err(e) => return Err(format!("Unable to open 7-Zip archive: {}", e)),
    };

    let any_enc = reader
        .archive()
        .folders
        .iter()
        .any(|f| f.coders.iter().any(|c| c.decompression_method_id() == [0x06, 0xF1, 0x07, 0x01]));

    let mut entries = Vec::with_capacity(reader.archive().files.len().min(MAX_ZIP_ENTRIES));
    for f in reader.archive().files.iter().take(MAX_ZIP_ENTRIES) {
        let norm = f.name().replace('\\', "/");
        let dir = f.is_directory();
        let name = Path::new(norm.trim_end_matches('/'))
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| norm.clone());
        entries.push(ArchiveEntryInfo {
            path: norm,
            name,
            dir,
            uncompressed_size: f.size,
            compressed_size: f.compressed_size,
        });
    }
    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then(a.path.cmp(&b.path)));
    Ok((entries, any_enc))
}

fn read_7z_entry_native(archive_path: &Path, entry_path: &str, password: Option<&str>) -> Result<Vec<u8>, String> {
    validate_archive_entry_name(entry_path)?;
    let pw = match password {
        Some(p) => sevenz_rust::Password::from(p),
        None => sevenz_rust::Password::empty(),
    };
    let mut reader = match sevenz_rust::SevenZReader::open(archive_path, pw) {
        Ok(r) => r,
        Err(sevenz_rust::Error::PasswordRequired) | Err(sevenz_rust::Error::MaybeBadPassword(_)) => {
            return Err("Incorrect or missing 7-Zip archive password.".into());
        }
        Err(e) => return Err(format!("Unable to open 7-Zip archive: {}", e)),
    };

    let mut found: Option<Vec<u8>> = None;
    let mut skipped_bytes: u64 = 0;
    let target_norm = entry_path.replace('\\', "/");

    let res = reader.for_each_entries(|entry, r| {
        let norm = entry.name().replace('\\', "/");
        if norm == target_norm {
            if entry.is_directory() {
                return Ok(false);
            }
            if entry.size > MAX_DECOMPRESS_BYTES {
                return Err(sevenz_rust::Error::other("Archive entry exceeds safety limit"));
            }
            let data = read_bounded(r, MAX_DECOMPRESS_BYTES)
                .map_err(|msg| sevenz_rust::Error::other(msg))?;
            found = Some(data);
            return Ok(false);
        }
        if entry.has_stream && entry.size > 0 {
            if skipped_bytes.saturating_add(entry.size) > MAX_CONTAINER_BYTES {
                return Err(sevenz_rust::Error::other("Solid 7-Zip stream exceeds safety skip limit"));
            }
            let copied = std::io::copy(&mut r.take(MAX_DECOMPRESS_BYTES + 1), &mut std::io::sink())
                .map_err(sevenz_rust::Error::io)?;
            skipped_bytes = skipped_bytes.saturating_add(copied);
        }
        Ok(true)
    });

    match res {
        Ok(()) => found.ok_or_else(|| format!("Entry '{}' not found in 7-Zip archive.", entry_path)),
        Err(sevenz_rust::Error::PasswordRequired) | Err(sevenz_rust::Error::MaybeBadPassword(_)) => {
            Err("Incorrect 7-Zip archive password.".into())
        }
        Err(sevenz_rust::Error::ChecksumVerificationFailed) if password.is_some() => {
            Err("Incorrect 7-Zip archive password.".into())
        }
        Err(e) => Err(format!("Failed to extract 7-Zip entry: {}", e)),
    }
}

fn list_external_archive_entries(archive_path: &Path) -> Result<(Vec<ArchiveEntryInfo>, bool), String> {
    use std::process::Command;

    if is_7z_archive(archive_path) {
        return list_7z_entries_native(archive_path, None);
    }

    // Try lsar -j first for RAR/CBR archives
    if let Ok(out) = Command::new("lsar")
        .args(["-j", "-p", "", "--"])
        .arg(archive_path)
        .output()
    {
        if out.status.success() {
            if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                if let Some(arr) = val.get("lsarContents").and_then(|v| v.as_array()) {
                    let mut entries = Vec::with_capacity(arr.len().min(MAX_ZIP_ENTRIES));
                    let mut any_enc = false;
                    for item in arr.iter().take(MAX_ZIP_ENTRIES) {
                        if item.get("XADIsEncrypted").and_then(|v| v.as_i64()).unwrap_or(0) != 0
                            || item.get("XADIsEncrypted").and_then(|v| v.as_bool()).unwrap_or(false)
                        {
                            any_enc = true;
                        }
                        if let Some(p) = item.get("XADFileName").and_then(|v| v.as_str()) {
                            let norm = p.replace('\\', "/");
                            let dir = item.get("XADIsDirectory").and_then(|v| v.as_bool()).unwrap_or(false)
                                || norm.ends_with('/');
                            let name = Path::new(norm.trim_end_matches('/'))
                                .file_name()
                                .map(|s| s.to_string_lossy().into_owned())
                                .unwrap_or_else(|| norm.clone());
                            entries.push(ArchiveEntryInfo {
                                path: norm,
                                name,
                                dir,
                                uncompressed_size: item.get("XADFileSize").and_then(|v| v.as_u64()).unwrap_or(0),
                                compressed_size: item.get("XADCompressedSize").and_then(|v| v.as_u64()).unwrap_or(0),
                            });
                        }
                    }
                    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then(a.path.cmp(&b.path)));
                    return Ok((entries, any_enc));
                }
            }
        }
    }

    // Try 7z / 7zz / 7za -slt
    for bin in ["7z", "7zz", "7za"] {
        if let Ok(out) = Command::new(bin)
            .args(["l", "-slt", "-ba", "-p-", "--"])
            .arg(archive_path)
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                return Ok(parse_7z_slt_entries(&text));
            }
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            if combined.to_lowercase().contains("password") || combined.to_lowercase().contains("encrypted") {
                return Ok((Vec::new(), true));
            }
        }
    }

    Err("To inspect .7z / .rar / .cbr archives, install 7-Zip (7z) or The Unarchiver (lsar/unar) on your system.".into())
}

pub fn list_archive_entries_with_password(file_path: &str, password: &str) -> Result<Vec<ArchiveEntryInfo>, String> {
    use std::process::Command;
    let archive_path = Path::new(file_path);
    if is_7z_archive(archive_path) {
        let (entries, _) = list_7z_entries_native(archive_path, Some(password))?;
        return Ok(entries);
    }
    if let Ok(f) = File::open(archive_path) {
        if let Ok(archive) = ZipArchive::new(f) {
            let (entries, _) = list_zip_entries_with_enc(archive);
            return Ok(entries);
        }
    }
    if let Ok(out) = Command::new("lsar")
        .args(["-j", "-p", password, "--"])
        .arg(archive_path)
        .output()
    {
        if out.status.success() {
            if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                if let Some(arr) = val.get("lsarContents").and_then(|v| v.as_array()) {
                    let mut entries = Vec::with_capacity(arr.len().min(MAX_ZIP_ENTRIES));
                    for item in arr.iter().take(MAX_ZIP_ENTRIES) {
                        if let Some(p) = item.get("XADFileName").and_then(|v| v.as_str()) {
                            let norm = p.replace('\\', "/");
                            let dir = item.get("XADIsDirectory").and_then(|v| v.as_bool()).unwrap_or(false)
                                || norm.ends_with('/');
                            let name = Path::new(norm.trim_end_matches('/'))
                                .file_name()
                                .map(|s| s.to_string_lossy().into_owned())
                                .unwrap_or_else(|| norm.clone());
                            entries.push(ArchiveEntryInfo {
                                path: norm,
                                name,
                                dir,
                                uncompressed_size: item.get("XADFileSize").and_then(|v| v.as_u64()).unwrap_or(0),
                                compressed_size: item.get("XADCompressedSize").and_then(|v| v.as_u64()).unwrap_or(0),
                            });
                        }
                    }
                    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then(a.path.cmp(&b.path)));
                    return Ok(entries);
                }
            }
        }
    }
    let pw_flag = format!("-p{}", password);
    for bin in ["7z", "7zz", "7za"] {
        if let Ok(out) = Command::new(bin)
            .args(["l", "-slt", "-ba", &pw_flag, "--"])
            .arg(archive_path)
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let (entries, _) = parse_7z_slt_entries(&text);
                return Ok(entries);
            }
        }
    }
    Err("Incorrect password or unsupported encrypted archive.".into())
}

fn read_external_archive_entry_pw(archive_path: &Path, entry_path: &str, password: Option<&str>) -> Result<Vec<u8>, String> {
    use std::process::{Command, Stdio};
    validate_archive_entry_name(entry_path)?;
    if is_7z_archive(archive_path) {
        return read_7z_entry_native(archive_path, entry_path, password);
    }
    let entry_alt = entry_path.replace('/', "\\");

    let run_stdout = |mut cmd: Command| -> Option<Result<Vec<u8>, String>> {
        let mut child = cmd.stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
        let stdout = child.stdout.take()?;
        let res = read_bounded(stdout, MAX_DECOMPRESS_BYTES);
        let status = child.wait().ok()?;
        if status.success() {
            Some(res)
        } else {
            None
        }
    };

    let pw_flag_7z = match password {
        Some(pw) => format!("-p{}", pw),
        None => "-p-".to_string(),
    };
    for bin in ["7z", "7zz", "7za"] {
        for candidate in [entry_path, entry_alt.as_str()] {
            let mut cmd = Command::new(bin);
            cmd.args(["x", "-so", &pw_flag_7z, "--"]).arg(archive_path).arg(candidate);
            if let Some(res) = run_stdout(cmd) {
                return res;
            }
        }
    }

    let pw_val = password.unwrap_or("");
    for candidate in [entry_path, entry_alt.as_str()] {
        let mut cmd = Command::new("unar");
        cmd.args(["-o", "-", "-p", pw_val, "-q", "--"]).arg(archive_path).arg(candidate);
        if let Some(res) = run_stdout(cmd) {
            return res;
        }
    }

    for candidate in [entry_path, entry_alt.as_str()] {
        let mut cmd = Command::new("unrar");
        cmd.args(["p", "-inul", &pw_flag_7z, "--"]).arg(archive_path).arg(candidate);
        if let Some(res) = run_stdout(cmd) {
            return res;
        }
    }

    if password.is_some() {
        Err("Incorrect password or unsupported encryption for this archive entry.".into())
    } else {
        Err(format!("Failed to extract '{}' from archive (may be encrypted or require 7z/unar/unrar).", entry_path))
    }
}

fn read_external_archive_entry(archive_path: &Path, entry_path: &str) -> Result<Vec<u8>, String> {
    read_external_archive_entry_pw(archive_path, entry_path, None)
}

pub fn read_archive_entry_with_password_bytes(
    file_path: &str,
    entry_path: &str,
    password: &str,
) -> Result<Vec<u8>, String> {
    validate_archive_entry_name(entry_path)?;
    let path_obj = Path::new(file_path);
    let file = File::open(path_obj).map_err(|e| e.to_string())?;
    if let Ok(mut archive) = ZipArchive::new(file) {
        match archive.by_name_decrypt(entry_path, password.as_bytes()) {
            Ok(entry) => {
                if entry.size() > MAX_DECOMPRESS_BYTES {
                    return Err("Archive entry exceeds safety limit".into());
                }
                return read_bounded(entry, MAX_DECOMPRESS_BYTES);
            }
            Err(zip::result::ZipError::InvalidPassword) => {
                return Err("Incorrect archive password.".into());
            }
            Err(_) => {
                // Fallback for WinZip AES ZIPs via 7z/unar when installed
                if let Ok(bytes) = read_external_archive_entry_pw(path_obj, entry_path, Some(password)) {
                    return Ok(bytes);
                }
                return Err("Incorrect password or unsupported ZIP encryption method (AES ZIP requires 7z/unar).".into());
            }
        }
    }
    read_external_archive_entry_pw(path_obj, entry_path, Some(password))
}

fn inspect_buffer(
    buf: &[u8],
    file_path: String,
    file_name: String,
    total_size: u64,
    modified: Option<String>,
    created: Option<String>,
    partial_read: bool,
    sample_size: Option<usize>,
    archive_parent: Option<String>,
    archive_entry: Option<String>,
    mode: &str,
    encoding: &str,
    disk_file_for_zip: Option<&Path>,
) -> Result<FileResponse, String> {
    let ext = Path::new(&file_name)
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    let base_lower = file_name.to_lowercase();
    let magic = detect_magic(buf);

    let mut meta = FileMeta {
        name: file_name.clone(),
        path: file_path.clone(),
        extension: if ext.is_empty() { "(none)".into() } else { ext.clone() },
        size: total_size,
        modified: modified.clone(),
        created: created.clone(),
        magic_label: magic.as_ref().map(|m| m.label.clone()),
        mime: magic.as_ref().map(|m| m.mime.clone()),
        sha256: None,
        md5: None,
        partial_read,
        sample_size,
        chunk_offset: 0,
        archive_parent: archive_parent.clone(),
        archive_entry: archive_entry.clone(),
        encrypted: false,
        encryption_kind: None,
    };

    if mode == "hex" {
        return Ok(FileResponse {
            meta,
            kind: "hex".into(),
            format_label: "Hex Inspector".into(),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }
    if mode == "info" {
        return Ok(FileResponse {
            meta,
            kind: "info".into(),
            format_label: "File Metadata & Diagnostics".into(),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }
    if mode == "strings" {
        let (strings, truncated) = extract_readable_strings(buf, 4, 1500);
        return Ok(FileResponse {
            meta,
            kind: "strings".into(),
            format_label: "Extracted Readable Strings".into(),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: Some(strings),
            strings_truncated: truncated,
        });
    }
    if mode == "text" {
        let (text, enc_used) = decode_buffer(buf, encoding);
        return Ok(FileResponse {
            meta,
            kind: "code".into(),
            format_label: "Plain Text".into(),
            detected_encoding: Some(enc_used),
            text: Some(text),
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    if total_size == 0 {
        return Ok(FileResponse {
            meta,
            kind: "code".into(),
            format_label: "Empty File".into(),
            detected_encoding: Some("utf8".into()),
            text: Some(String::new()),
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // GZIP auto-decompress (bounded against gzip bombs)
    if (magic.as_ref().map(|m| m.kind.as_str()) == Some("gzip") || ext == ".gz") && total_size <= MAX_CONTAINER_BYTES {
        let full_gz = if let Some(p) = disk_file_for_zip {
            fs::read(p).map_err(|e| e.to_string())?
        } else {
            buf.to_vec()
        };
        let decoder = GzDecoder::new(full_gz.as_slice());
        let out = read_bounded(decoder, MAX_DECOMPRESS_BYTES)?;
        let inner_name = file_name.strip_suffix(".gz").unwrap_or("decompressed").to_string();
        let out_len = out.len() as u64;
        let mut inner = inspect_buffer(
            &out,
            format!("{}::{}", file_path, inner_name),
            inner_name.clone(),
            out_len,
            modified,
            created,
            false,
            None,
            archive_parent,
            archive_entry,
            "auto",
            encoding,
            None,
        )?;
        inner.meta.name = format!("{} (decompressed -> {})", file_name, inner_name);
        return Ok(inner);
    }

    // PDF (handled via zero-Base64 raw binary IPC / range transport on frontend!)
    if ext == ".pdf" || magic.as_ref().map(|m| m.kind.as_str()) == Some("pdf") {
        return Ok(FileResponse {
            meta,
            kind: "pdf".into(),
            format_label: "PDF Document".into(),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // SVG (strictly sandboxed in frontend)
    let magic_kind = magic.as_ref().map(|m| m.kind.as_str());
    if is_svg_ext(&ext) {
        let (text, enc_used) = decode_buffer(buf, encoding);
        return Ok(FileResponse {
            meta,
            kind: "svg".into(),
            format_label: "Scalable Vector Graphics (.svg)".into(),
            detected_encoding: Some(enc_used),
            text: Some(text),
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // Video / Audio
    if is_video_ext(&ext) || magic_kind == Some("video") {
        if total_size > MAX_CONTAINER_BYTES {
            return Err(format!("Video exceeds {} MB browser memory limit.", MAX_CONTAINER_BYTES / (1024 * 1024)));
        }
        return Ok(FileResponse {
            meta,
            kind: "video".into(),
            format_label: magic.map(|m| m.label).unwrap_or_else(|| format!("Video ({})", ext.trim_start_matches('.').to_uppercase())),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }
    if is_audio_ext(&ext) || magic_kind == Some("audio") {
        if total_size > MAX_CONTAINER_BYTES {
            return Err(format!("Audio exceeds {} MB browser memory limit.", MAX_CONTAINER_BYTES / (1024 * 1024)));
        }
        return Ok(FileResponse {
            meta,
            kind: "audio".into(),
            format_label: magic.map(|m| m.label).unwrap_or_else(|| format!("Audio ({})", ext.trim_start_matches('.').to_uppercase())),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // Fonts (.ttf, .otf, .woff, .woff2)
    if is_font_ext(&ext) || magic_kind == Some("font") {
        return Ok(FileResponse {
            meta,
            kind: "font".into(),
            format_label: magic.map(|m| m.label).unwrap_or_else(|| format!("Font ({})", ext.trim_start_matches('.').to_uppercase())),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // 3D / CAD Models (.obj, .stl, .gltf, .glb)
    if is_model3d_ext(&ext) || magic_kind == Some("model3d") {
        return Ok(FileResponse {
            meta,
            kind: "model3d".into(),
            format_label: magic.map(|m| m.label).unwrap_or_else(|| format!("3D Model ({})", ext.trim_start_matches('.').to_uppercase())),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // Email & Chat Exports (.eml, .mbox)
    if is_email_ext(&ext) {
        let (text, enc_used) = decode_buffer(buf, encoding);
        return Ok(FileResponse {
            meta,
            kind: "email".into(),
            format_label: if ext == ".mbox" { "Mailbox Export (.mbox)".into() } else { "Email Message (.eml)".into() },
            detected_encoding: Some(enc_used),
            text: Some(text),
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // Images
    if is_image_ext(&ext) || magic_kind == Some("image") {
        return Ok(FileResponse {
            meta,
            kind: "image".into(),
            format_label: magic.map(|m| m.label).unwrap_or_else(|| "Image".into()),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // SQLite
    if magic_kind == Some("sqlite") || ext == ".sqlite" || ext == ".sqlite3" {
        if total_size > MAX_CONTAINER_BYTES {
            return Err(format!("Database exceeds {} MB browser memory limit; open in Hex mode to inspect raw bytes.", MAX_CONTAINER_BYTES / (1024 * 1024)));
        }
        return Ok(FileResponse {
            meta,
            kind: "sqlite".into(),
            format_label: "SQLite Database".into(),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // Apache Parquet
    if magic_kind == Some("parquet") || ext == ".parquet" {
        return Ok(FileResponse {
            meta,
            kind: "parquet".into(),
            format_label: "Apache Parquet Table".into(),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // Spreadsheets
    if is_spreadsheet_ext(&ext) {
        if ext == ".csv" || ext == ".tsv" {
            let (text, enc_used) = decode_buffer(buf, encoding);
            return Ok(FileResponse {
                meta,
                kind: "csv".into(),
                format_label: if ext == ".tsv" { "TSV Table".into() } else { "CSV Table".into() },
                detected_encoding: Some(enc_used),
                text: Some(text),
                entries: None,
                strings: None,
                strings_truncated: false,
            });
        }
        if total_size > MAX_CONTAINER_BYTES {
            return Err(format!("Spreadsheet exceeds {} MB browser memory limit.", MAX_CONTAINER_BYTES / (1024 * 1024)));
        }
        return Ok(FileResponse {
            meta,
            kind: "spreadsheet".into(),
            format_label: format!("Spreadsheet ({})", ext.trim_start_matches('.').to_uppercase()),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // ZIP / OpenXML / EPUB — read central directory directly on disk via File::seek (handles multi-GB ZIPs!)
    if magic_kind == Some("zip") || is_pure_archive_ext(&ext) || is_office_container_ext(&ext) {
        let archive_res = if let Some(p) = disk_file_for_zip {
            File::open(p).ok().and_then(|f| ZipArchive::new(f).ok().map(|a| list_zip_entries_with_enc(a)))
        } else {
            ZipArchive::new(std::io::Cursor::new(buf)).ok().map(|a| list_zip_entries_with_enc(a))
        };

        if let Some((entries, zip_enc)) = archive_res {
            if zip_enc {
                meta.encrypted = true;
                meta.encryption_kind = Some("zip".into());
            }
            let is_office_doc = is_office_container_ext(&ext)
                || entries.iter().any(|e| {
                    e.path == "word/document.xml"
                        || e.path == "xl/workbook.xml"
                        || e.path == "ppt/presentation.xml"
                        || e.path == "content.xml"
                        || e.path == "META-INF/container.xml"
                });

            if is_office_doc {
                if total_size > MAX_CONTAINER_BYTES {
                    return Err(format!(
                        "Document exceeds {} MB container limit; open inner XML files via Archive mode or inspect in Hex.",
                        MAX_CONTAINER_BYTES / (1024 * 1024)
                    ));
                }
                return Ok(FileResponse {
                    meta,
                    kind: "zip_or_office".into(),
                    format_label: format!("Document ({})", if ext.is_empty() { "OpenXML".into() } else { ext.trim_start_matches('.').to_uppercase() }),
                    detected_encoding: None,
                    text: None,
                    entries: Some(entries),
                    strings: None,
                    strings_truncated: false,
                });
            }

            // Pure ZIP / CBZ / JAR / APK / WHL: Rust already listed entries directly from disk!
            if is_comic_archive_ext(&ext) && mode == "auto" {
                return Ok(FileResponse {
                    meta,
                    kind: "comic".into(),
                    format_label: "Comic Book Archive (.cbz)".into(),
                    detected_encoding: None,
                    text: None,
                    entries: Some(entries),
                    strings: None,
                    strings_truncated: false,
                });
            }

            return Ok(FileResponse {
                meta,
                kind: "archive".into(),
                format_label: format!("Archive ({})", if ext.is_empty() { "ZIP".into() } else { ext.trim_start_matches('.').to_uppercase() }),
                detected_encoding: None,
                text: None,
                entries: Some(entries),
                strings: None,
                strings_truncated: false,
            });
        }
    }

    // 7-Zip / RAR / CBR Archives (via safe external CLI tools when available)
    if magic_kind == Some("7z") || magic_kind == Some("rar") || is_external_archive_ext(&ext) {
        if let Some(p) = disk_file_for_zip {
            let (entries, ext_enc) = list_external_archive_entries(p)?;
            if ext_enc {
                meta.encrypted = true;
                meta.encryption_kind = Some(if magic_kind == Some("7z") || ext == ".7z" { "7z" } else { "rar" }.into());
            }
            if is_comic_archive_ext(&ext) && mode == "auto" {
                return Ok(FileResponse {
                    meta,
                    kind: "comic".into(),
                    format_label: "Comic Book Archive (.cbr)".into(),
                    detected_encoding: None,
                    text: None,
                    entries: Some(entries),
                    strings: None,
                    strings_truncated: false,
                });
            }
            return Ok(FileResponse {
                meta,
                kind: "archive".into(),
                format_label: if magic_kind == Some("7z") || ext == ".7z" {
                    "Archive (7-Zip)".into()
                } else {
                    "Archive (RAR)".into()
                },
                detected_encoding: None,
                text: None,
                entries: Some(entries),
                strings: None,
                strings_truncated: false,
            });
        }
    }

    // RTF
    if magic_kind == Some("rtf") || ext == ".rtf" {
        let (raw, enc_used) = decode_buffer(buf, "latin1");
        return Ok(FileResponse {
            meta,
            kind: "rtf".into(),
            format_label: "Rich Text Format (.rtf)".into(),
            detected_encoding: Some(enc_used),
            text: Some(raw),
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // Legacy OLE2 (.doc / .xls / .ppt) or Encrypted OOXML (.docx / .xlsx / .pptx) or Outlook (.msg)
    if magic_kind == Some("ole2") {
        if let Some(p) = disk_file_for_zip {
            if crate::media_msg_engine::is_ole2_encrypted_ooxml(p) {
                meta.encrypted = true;
                meta.encryption_kind = Some("ooxml".into());
                return Ok(FileResponse {
                    meta,
                    kind: "encrypted-ooxml".into(),
                    format_label: format!("Encrypted Office Document ({})", ext.trim_start_matches('.').to_uppercase()),
                    detected_encoding: None,
                    text: None,
                    entries: None,
                    strings: None,
                    strings_truncated: false,
                });
            }
            if ext == ".msg" || crate::media_msg_engine::is_ole2_outlook_msg(p) {
                return Ok(FileResponse {
                    meta,
                    kind: "msg".into(),
                    format_label: "Outlook Email Message (.msg)".into(),
                    detected_encoding: None,
                    text: None,
                    entries: None,
                    strings: None,
                    strings_truncated: false,
                });
            }
        }
        if ext == ".xls" && total_size <= MAX_CONTAINER_BYTES {
            return Ok(FileResponse {
                meta,
                kind: "spreadsheet".into(),
                format_label: "Excel 97-2003 (.xls)".into(),
                detected_encoding: None,
                text: None,
                entries: None,
                strings: None,
                strings_truncated: false,
            });
        }
        let (strings, truncated) = extract_readable_strings(buf, 5, 6000);
        return Ok(FileResponse {
            meta,
            kind: "strings".into(),
            format_label: "Legacy Office Document (Extracted Text)".into(),
            detected_encoding: None,
            text: None,
            entries: None,
            strings: Some(strings),
            strings_truncated: truncated,
        });
    }

    // Text / Code / Markdown / JSON / HTML / Extensionless Text
    let (is_text, _) = detect_text_heuristic(buf);
    if is_code_ext(&ext) || is_known_text_name(&base_lower) || (is_text && magic_kind != Some("binary")) {
        let (text, enc_used) = decode_buffer(buf, encoding);
        let kind = match ext.as_str() {
            ".md" | ".markdown" => "markdown",
            ".html" | ".htm" => "html",
            ".json" => "json",
            _ => "code",
        };
        let label = match kind {
            "markdown" => "Markdown Document".into(),
            "html" => "HTML Document".into(),
            "json" => "JSON Data".into(),
            _ => {
                if ext.is_empty() {
                    "Plain Text".into()
                } else {
                    format!("{} Text / Source", ext.trim_start_matches('.').to_uppercase())
                }
            }
        };
        return Ok(FileResponse {
            meta,
            kind: kind.into(),
            format_label: label,
            detected_encoding: Some(enc_used),
            text: Some(text),
            entries: None,
            strings: None,
            strings_truncated: false,
        });
    }

    // Universal fallback for any binary / unknown file (uses fast 256 KB sample if file is huge)
    let (strings, truncated) = extract_readable_strings(buf, 4, 1500);
    Ok(FileResponse {
        meta,
        kind: "binary-smart".into(),
        format_label: magic.map(|m| m.label).unwrap_or_else(|| "Binary / Unknown File".into()),
        detected_encoding: None,
        text: None,
        entries: None,
        strings: Some(strings),
        strings_truncated: truncated,
    })
}

fn list_zip_entries_with_enc<R: Read + Seek>(mut archive: ZipArchive<R>) -> (Vec<ArchiveEntryInfo>, bool) {
    let count = archive.len().min(MAX_ZIP_ENTRIES);
    let mut entries = Vec::with_capacity(count);
    let mut any_encrypted = false;
    for i in 0..count {
        match archive.by_index(i) {
            Ok(f) => {
                if f.encrypted() {
                    any_encrypted = true;
                }
                let p = f.name().to_string();
                let name = Path::new(p.trim_end_matches('/'))
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| p.clone());
                entries.push(ArchiveEntryInfo {
                    dir: f.is_dir(),
                    path: p,
                    name,
                    uncompressed_size: f.size(),
                    compressed_size: f.compressed_size(),
                });
            }
            Err(zip::result::ZipError::UnsupportedArchive(msg)) if msg.to_lowercase().contains("password") || msg.to_lowercase().contains("encrypt") => {
                any_encrypted = true;
            }
            Err(_) => {}
        }
    }
    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then(a.path.cmp(&b.path)));
    (entries, any_encrypted)
}

pub fn inspect_inline_bytes_request(
    file_name: String,
    bytes: &[u8],
    mode: Option<&str>,
    encoding: Option<&str>,
) -> Result<FileResponse, String> {
    let m = mode.unwrap_or("auto");
    let e = encoding.unwrap_or("auto");
    inspect_buffer(
        bytes,
        format!("inline://{}", file_name),
        file_name,
        bytes.len() as u64,
        None,
        None,
        false,
        None,
        None,
        None,
        m,
        e,
        None,
    )
}

pub fn read_file_request(req: ReadRequest) -> Result<FileResponse, String> {
    let mode = req.mode.as_deref().unwrap_or("auto");
    let encoding = req.encoding.as_deref().unwrap_or("auto");
    let path_obj = Path::new(&req.file_path);
    let metadata = fs::metadata(path_obj).map_err(|e| format!("Cannot read file: {}", e))?;
    if !metadata.is_file() {
        return Err("Selected path is not a file".into());
    }

    let modified = format_system_time(metadata.modified());
    let created = format_system_time(metadata.created());

    if let Some(entry_path) = req.archive_entry {
        validate_archive_entry_name(&entry_path)?;
        let (buf, entry_size, partial, sample_len) = {
            let file = File::open(path_obj).map_err(|e| e.to_string())?;
            if let Ok(mut archive) = ZipArchive::new(file) {
                let entry = archive.by_name(&entry_path).map_err(|e| e.to_string())?;
                let entry_size = entry.size();
                if entry_size > MAX_DECOMPRESS_BYTES {
                    return Err(format!("Archive entry exceeds {} MB safety limit", MAX_DECOMPRESS_BYTES / (1024 * 1024)));
                }
                let entry_name = Path::new(&entry_path)
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| entry_path.clone());
                let entry_ext = Path::new(&entry_name)
                    .extension()
                    .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
                    .unwrap_or_default();

                let is_binary_container = entry_ext == ".pdf"
                    || is_image_ext(&entry_ext)
                    || entry_ext == ".sqlite"
                    || entry_ext == ".sqlite3"
                    || entry_ext == ".db"
                    || entry_ext == ".parquet"
                    || is_pure_archive_ext(&entry_ext)
                    || is_external_archive_ext(&entry_ext)
                    || is_office_container_ext(&entry_ext)
                    || (is_spreadsheet_ext(&entry_ext) && entry_ext != ".csv" && entry_ext != ".tsv")
                    || entry_ext == ".gz";

                let fast_chunk_only = mode == "hex"
                    || mode == "info"
                    || mode == "strings"
                    || (entry_size > TEXT_CHUNK_BYTES as u64 && (mode == "text" || !is_binary_container));

                if mode == "hex" || mode == "info" {
                    let probe_cap = (HEADER_PROBE_BYTES as u64).min(entry_size);
                    let b = read_bounded(entry.take(probe_cap), HEADER_PROBE_BYTES as u64)?;
                    (b, entry_size, false, None)
                } else if fast_chunk_only && entry_size > TEXT_CHUNK_BYTES as u64 {
                    let b = read_bounded(entry.take(TEXT_CHUNK_BYTES as u64), TEXT_CHUNK_BYTES as u64)?;
                    let n = b.len();
                    (b, entry_size, true, Some(n))
                } else {
                    let b = read_bounded(entry, MAX_DECOMPRESS_BYTES)?;
                    (b, entry_size, false, None)
                }
            } else {
                let b = read_external_archive_entry(path_obj, &entry_path)?;
                let sz = b.len() as u64;
                (b, sz, false, None)
            }
        };

        let entry_name = Path::new(&entry_path)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| entry_path.clone());

        return inspect_buffer(
            &buf,
            format!("{}::{}", req.file_path, entry_path),
            entry_name,
            entry_size,
            None,
            None,
            partial,
            sample_len,
            Some(req.file_path),
            Some(entry_path),
            mode,
            encoding,
            None,
        );
    }

    let file_name = path_obj
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Untitled".into());

    let total_size = metadata.len();
    let mut f = File::open(path_obj).map_err(|e| e.to_string())?;

    // Fast path: read only header probe first (64 KB) to detect type without reading 50+ MB upfront!
    let probe_len = (total_size as usize).min(HEADER_PROBE_BYTES);
    let mut probe = vec![0u8; probe_len];
    if probe_len > 0 {
        f.read_exact(&mut probe).map_err(|e| e.to_string())?;
    }

    // For Hex / Info modes, zero bulk read needed!
    if mode == "hex" || mode == "info" {
        return inspect_buffer(
            &probe,
            req.file_path,
            file_name,
            total_size,
            modified,
            created,
            false,
            None,
            None,
            None,
            mode,
            encoding,
            None,
        );
    }

    // For Strings mode, read up to 2 MB sample (fast even on multi-GB binaries!)
    if mode == "strings" {
        let sample_len = (total_size as usize).min(LARGE_SAMPLE_BYTES);
        let mut sample = vec![0u8; sample_len];
        f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        if sample_len > 0 {
            f.read_exact(&mut sample).map_err(|e| e.to_string())?;
        }
        return inspect_buffer(
            &sample,
            req.file_path,
            file_name,
            total_size,
            modified,
            created,
            total_size > LARGE_SAMPLE_BYTES as u64,
            if total_size > LARGE_SAMPLE_BYTES as u64 { Some(sample_len) } else { None },
            None,
            None,
            "strings",
            encoding,
            None,
        );
    }

    // For Text mode on files > 256 KB, read only a fast 256 KB chunk!
    if mode == "text" && total_size > TEXT_CHUNK_BYTES as u64 {
        let mut chunk = vec![0u8; TEXT_CHUNK_BYTES];
        f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        f.read_exact(&mut chunk).map_err(|e| e.to_string())?;
        return inspect_buffer(
            &chunk,
            req.file_path,
            file_name,
            total_size,
            modified,
            created,
            true,
            Some(TEXT_CHUNK_BYTES),
            None,
            None,
            "text",
            encoding,
            None,
        );
    }

    // If file is <= 4 MB, read whole file for instant full inline editing/rendering
    if total_size <= MAX_TEXT_INLINE_BYTES {
        let mut full = vec![0u8; total_size as usize];
        f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        if !full.is_empty() {
            f.read_exact(&mut full).map_err(|e| e.to_string())?;
        }
        return inspect_buffer(
            &full,
            req.file_path.clone(),
            file_name,
            total_size,
            modified,
            created,
            false,
            None,
            None,
            None,
            mode,
            encoding,
            Some(path_obj),
        );
    }

    // For files > 4 MB: pass probe + disk path for instant PDF/ZIP/Office/Image routing,
    // or read a fast 2 MB chunk for large Text/CSV/RTF/Strings!
    let magic = detect_magic(&probe);
    let magic_kind = magic.as_ref().map(|m| m.kind.as_str());
    let ext = Path::new(&file_name)
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default();

    let uses_raw_or_disk_stream = mode == "auto" && (
        ext == ".pdf" || magic_kind == Some("pdf")
        || is_image_ext(&ext) || magic_kind == Some("image")
        || is_video_ext(&ext) || magic_kind == Some("video")
        || is_audio_ext(&ext) || magic_kind == Some("audio")
        || is_font_ext(&ext) || magic_kind == Some("font")
        || is_model3d_ext(&ext) || magic_kind == Some("model3d")
        || magic_kind == Some("sqlite") || ext == ".sqlite" || ext == ".sqlite3"
        || magic_kind == Some("parquet") || ext == ".parquet"
        || magic_kind == Some("zip") || is_pure_archive_ext(&ext) || is_office_container_ext(&ext)
        || magic_kind == Some("7z") || magic_kind == Some("rar") || is_external_archive_ext(&ext)
        || magic_kind == Some("ole2")
        || (is_spreadsheet_ext(&ext) && ext != ".csv" && ext != ".tsv")
        || magic_kind == Some("gzip") || ext == ".gz"
    );

    if uses_raw_or_disk_stream {
        return inspect_buffer(
            &probe,
            req.file_path.clone(),
            file_name,
            total_size,
            modified,
            created,
            false,
            None,
            None,
            None,
            mode,
            encoding,
            Some(path_obj),
        );
    }

    // Large Text / Log / CSV / Binary > 4 MB -> fast 2 MB chunk!
    let chunk_len = (total_size as usize).min(TEXT_CHUNK_BYTES);
    let mut chunk = vec![0u8; chunk_len];
    f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    f.read_exact(&mut chunk).map_err(|e| e.to_string())?;

    inspect_buffer(
        &chunk,
        req.file_path,
        file_name,
        total_size,
        modified,
        created,
        true,
        Some(chunk_len),
        None,
        None,
        mode,
        encoding,
        None,
    )
}

pub fn read_text_slice(file_path: &str, offset: u64, length: usize, encoding: &str) -> Result<TextChunkResponse, String> {
    let safe_len = length.clamp(4096, 4 * 1024 * 1024);
    let mut file = File::open(file_path).map_err(|e| e.to_string())?;
    let total = file.metadata().map_err(|e| e.to_string())?.len();
    let start = offset.min(total);
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let to_read = ((total - start) as usize).min(safe_len);
    let mut buf = vec![0u8; to_read];
    if to_read > 0 {
        file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    }
    let (text, enc_used) = decode_buffer(&buf, encoding);
    Ok(TextChunkResponse {
        total_size: total,
        offset: start,
        bytes_read: to_read,
        text,
        detected_encoding: enc_used,
    })
}

pub fn read_raw_bytes(
    file_path: &str,
    archive_entry: Option<&str>,
    offset: Option<u64>,
    length: Option<u64>,
) -> Result<Vec<u8>, String> {
    if let Some(entry_path) = archive_entry {
        validate_archive_entry_name(entry_path)?;
        let file = File::open(file_path).map_err(|e| e.to_string())?;
        let full = if let Ok(mut archive) = ZipArchive::new(file) {
            let entry = archive.by_name(entry_path).map_err(|e| e.to_string())?;
            if entry.size() > MAX_DECOMPRESS_BYTES {
                return Err(format!("Archive entry exceeds {} MB safety limit", MAX_DECOMPRESS_BYTES / (1024 * 1024)));
            }
            read_bounded(entry, MAX_DECOMPRESS_BYTES)?
        } else {
            read_external_archive_entry(Path::new(file_path), entry_path)?
        };
        if let (Some(off), Some(len)) = (offset, length) {
            let start = (off as usize).min(full.len());
            let end = (start.saturating_add(len as usize)).min(full.len());
            return Ok(full[start..end].to_vec());
        }
        return Ok(full);
    }

    let mut file = File::open(file_path).map_err(|e| e.to_string())?;
    let total = file.metadata().map_err(|e| e.to_string())?.len();
    let start = offset.unwrap_or(0).min(total);
    let avail = total - start;
    let to_read = length.unwrap_or(avail).min(avail);
    if to_read > MAX_CONTAINER_BYTES {
        return Err(format!("Requested read exceeds {} MB safety limit", MAX_CONTAINER_BYTES / (1024 * 1024)));
    }
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; to_read as usize];
    if to_read > 0 {
        file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    }
    Ok(buf)
}

pub fn compute_hashes_streaming(file_path: &str) -> Result<FileHashesResponse, String> {
    let mut file = File::open(file_path).map_err(|e| e.to_string())?;
    let mut sha = Sha256::new();
    let mut md5 = Md5::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        sha.update(&buf[..n]);
        md5.update(&buf[..n]);
    }
    Ok(FileHashesResponse {
        md5: format!("{:x}", md5.finalize()),
        sha256: format!("{:x}", sha.finalize()),
    })
}

pub fn read_hex_slice(file_path: &str, archive_entry: Option<&str>, offset: u64, length: usize) -> Result<HexSliceResponse, String> {
    let safe_len = length.clamp(16, 65536);

    if let Some(entry_path) = archive_entry {
        validate_archive_entry_name(entry_path)?;
        let file = File::open(file_path).map_err(|e| e.to_string())?;
        let full = if let Ok(mut archive) = ZipArchive::new(file) {
            let entry = archive.by_name(entry_path).map_err(|e| e.to_string())?;
            read_bounded(entry, MAX_DECOMPRESS_BYTES)?
        } else {
            read_external_archive_entry(Path::new(file_path), entry_path)?
        };
        let total = full.len() as u64;
        let start = (offset as usize).min(full.len());
        let end = (start + safe_len).min(full.len());
        return Ok(HexSliceResponse {
            total_size: total,
            offset: start as u64,
            bytes: full[start..end].to_vec(),
        });
    }

    let mut file = File::open(file_path).map_err(|e| e.to_string())?;
    let total = file.metadata().map_err(|e| e.to_string())?.len();
    let start = offset.min(total);
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let to_read = ((total - start) as usize).min(safe_len);
    let mut buf = vec![0u8; to_read];
    if to_read > 0 {
        file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    }
    Ok(HexSliceResponse {
        total_size: total,
        offset: start,
        bytes: buf,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_magic_detection() {
        assert_eq!(detect_magic(b"%PDF-1.7").unwrap().kind, "pdf");
        assert_eq!(detect_magic(b"SQLite format 3\0").unwrap().kind, "sqlite");
        assert_eq!(detect_magic(&[0x50, 0x4B, 0x03, 0x04]).unwrap().kind, "zip");
        assert_eq!(detect_magic(&[0x4D, 0x5A, 0x90, 0x00]).unwrap().kind, "binary");
    }

    #[test]
    fn test_text_and_strings() {
        let res = inspect_buffer(
            b"Hello plain text\nline 2",
            "README".into(),
            "README".into(),
            23,
            None,
            None,
            false,
            None,
            None,
            None,
            "auto",
            "auto",
            None,
        )
        .unwrap();
        assert_eq!(res.kind, "code");
        assert_eq!(res.text.unwrap(), "Hello plain text\nline 2");

        let (strs, _) = extract_readable_strings(b"\x00\x01HelloWorld\x00\x02", 4, 100);
        assert!(strs.iter().any(|s| s.text == "HelloWorld"));
    }

    #[test]
    fn test_decompression_bomb_limit() {
        use flate2::{write::GzEncoder, Compression};
        use std::io::Write;
        let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(&vec![b'A'; 4096]).unwrap();
        let gz = enc.finish().unwrap();

        let ok = read_bounded(GzDecoder::new(gz.as_slice()), 8192);
        assert!(ok.is_ok());
        assert_eq!(ok.unwrap().len(), 4096);

        let blocked = read_bounded(GzDecoder::new(gz.as_slice()), 1024);
        assert!(blocked.is_err());
    }

    #[test]
    fn test_archive_entry_validation_and_cbz_detection() {
        assert!(validate_archive_entry_name("chapter1/001.jpg").is_ok());
        assert!(validate_archive_entry_name("../secret.txt").is_err());
        assert!(validate_archive_entry_name("a/../../b").is_err());
        assert!(validate_archive_entry_name("..\\secret.txt").is_err());
        assert!(validate_archive_entry_name("/etc/passwd").is_err());
        assert!(validate_archive_entry_name("bad\0name.jpg").is_err());
        assert!(is_comic_archive_ext(".cbz"));
        assert!(is_comic_archive_ext(".cbr"));
        assert!(!is_comic_archive_ext(".zip"));
    }

    #[test]
    fn test_7z_native_encrypted_and_plain() {
        let tmp = std::env::temp_dir().join("omnia_native_7z_test.7z");
        let _ = fs::remove_file(&tmp);
        {
            let mut sz = sevenz_rust::SevenZWriter::create(&tmp).unwrap();
            sz.set_content_methods(vec![
                sevenz_rust::AesEncoderOptions::new(sevenz_rust::Password::from("secret7z")).into(),
            ]);
            let mut entry = sevenz_rust::SevenZArchiveEntry::default();
            entry.name = "hello.txt".into();
            entry.has_stream = true;
            sz.push_archive_entry(entry, Some(b"Pure Rust 7z Secret Payload!".as_slice()))
                .unwrap();
            sz.finish().unwrap();
        }
        assert!(is_7z_archive(&tmp));
        let (entries, is_enc) = list_7z_entries_native(&tmp, None).unwrap();
        assert!(is_enc);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "hello.txt");
        assert!(read_7z_entry_native(&tmp, "hello.txt", Some("wrongpass")).is_err());
        let plain = read_7z_entry_native(&tmp, "hello.txt", Some("secret7z")).unwrap();
        assert_eq!(plain, b"Pure Rust 7z Secret Payload!");
        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn test_log_tail_and_folder_search() {
        let dir = std::env::temp_dir().join("omnia_folder_search_test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sub")).unwrap();
        let f1 = dir.join("app.log");
        let f2 = dir.join("sub/notes.txt");
        fs::write(&f1, "INFO started\nERROR failed connection\n").unwrap();
        fs::write(&f2, "Another line with ERROR inside\n").unwrap();

        let res = search_directory_files(&dir, "error", false, 50).unwrap();
        assert_eq!(res.matches.len(), 2);
        assert_eq!(res.matches[0].line_number, 2);

        let tail1 = read_log_tail_slice(f1.to_str().unwrap(), 0, "auto").unwrap();
        assert!(tail1.text.contains("INFO started"));
        fs::write(&f1, "INFO started\nERROR failed connection\nWARN disk 90%\n").unwrap();
        let tail2 = read_log_tail_slice(f1.to_str().unwrap(), tail1.next_offset, "auto").unwrap();
        assert!(!tail2.reset);
        assert_eq!(tail2.text.trim(), "WARN disk 90%");

        let _ = fs::remove_dir_all(&dir);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogTailResponse {
    pub total_size: u64,
    pub offset: u64,
    pub next_offset: u64,
    pub text: String,
    pub reset: bool,
}

pub fn read_log_tail_slice(file_path: &str, offset: u64, encoding: &str) -> Result<LogTailResponse, String> {
    let mut file = File::open(file_path).map_err(|e| e.to_string())?;
    let total = file.metadata().map_err(|e| e.to_string())?.len();
    let reset = total < offset;
    let start = if reset {
        total.saturating_sub(256 * 1024)
    } else {
        offset
    };
    let avail = total.saturating_sub(start);
    let to_read = (avail as usize).min(1024 * 1024);
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; to_read];
    if to_read > 0 {
        file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    }
    let (text, _) = decode_buffer(&buf, encoding);
    Ok(LogTailResponse {
        total_size: total,
        offset: start,
        next_offset: start + (to_read as u64),
        text,
        reset,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSearchMatch {
    pub file_path: String,
    pub rel_path: String,
    pub line_number: usize,
    pub preview: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSearchResponse {
    pub folder: String,
    pub scanned_files: usize,
    pub truncated: bool,
    pub matches: Vec<FolderSearchMatch>,
}

fn should_skip_dir_name(name: &str) -> bool {
    matches!(
        name,
        ".git" | "node_modules" | "target" | ".venv" | "venv" | "__pycache__" | ".next" | "dist" | "build"
    )
}

pub fn search_directory_files(
    folder_path: &Path,
    query: &str,
    case_sensitive: bool,
    max_results: usize,
) -> Result<FolderSearchResponse, String> {
    let q_clean = query.trim();
    if q_clean.is_empty() {
        return Err("Search query cannot be empty.".into());
    }
    let root = fs::canonicalize(folder_path).map_err(|e| format!("Cannot open folder: {}", e))?;
    if !root.is_dir() {
        return Err("Selected path is not a folder.".into());
    }

    let cap = max_results.clamp(10, 500);
    let needle = if case_sensitive {
        q_clean.to_string()
    } else {
        q_clean.to_lowercase()
    };

    let mut stack = vec![root.clone()];
    let mut visited_dirs = 0usize;
    let mut scanned_files = 0usize;
    let mut matches = Vec::new();
    let mut truncated = false;

    while let Some(dir) = stack.pop() {
        if visited_dirs >= 2000 || scanned_files >= 5000 || matches.len() >= cap {
            truncated = true;
            break;
        }
        visited_dirs += 1;
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = rd.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| e.file_name());

        for entry in entries {
            if matches.len() >= cap || scanned_files >= 5000 {
                truncated = true;
                break;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else { continue };
            if meta.file_type().is_symlink() {
                continue;
            }
            let name_str = entry.file_name().to_string_lossy().into_owned();
            if meta.is_dir() {
                if !should_skip_dir_name(&name_str) {
                    stack.push(path);
                }
                continue;
            }
            if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_TEXT_INLINE_BYTES {
                continue;
            }
            scanned_files += 1;

            let Ok(mut f) = File::open(&path) else { continue };
            let probe_len = (meta.len() as usize).min(4096);
            let mut probe = vec![0u8; probe_len];
            if f.read_exact(&mut probe).is_err() {
                continue;
            }
            let (is_text, _) = detect_text_heuristic(&probe);
            if !is_text {
                continue;
            }
            let mut full = Vec::with_capacity(meta.len() as usize);
            if f.seek(SeekFrom::Start(0)).is_err() || f.read_to_end(&mut full).is_err() {
                continue;
            }
            let (text, _) = decode_buffer(&full, "auto");
            let rel_path = path
                .strip_prefix(&root)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| name_str.clone());
            let abs_path = path.to_string_lossy().into_owned();

            for (idx, line) in text.lines().enumerate() {
                let hit = if case_sensitive {
                    line.contains(&needle)
                } else {
                    line.to_lowercase().contains(&needle)
                };
                if hit {
                    let preview: String = line.trim().chars().take(220).collect();
                    matches.push(FolderSearchMatch {
                        file_path: abs_path.clone(),
                        rel_path: rel_path.clone(),
                        line_number: idx + 1,
                        preview,
                    });
                    if matches.len() >= cap {
                        truncated = true;
                        break;
                    }
                }
            }
        }
    }

    matches.sort_by(|a, b| a.rel_path.cmp(&b.rel_path).then(a.line_number.cmp(&b.line_number)));
    Ok(FolderSearchResponse {
        folder: root.to_string_lossy().into_owned(),
        scanned_files,
        truncated,
        matches,
    })
}
