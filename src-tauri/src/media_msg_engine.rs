use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use cfb::CompoundFile;
use encoding_rs::UTF_16LE;
use serde::Serialize;
use std::fs::File;
use std::io::{Read, Seek};

const MAX_READ_CAP: usize = 64 * 1024 * 1024;
const MAX_PROBE_CAP: usize = 512 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaMetadataField {
    pub key: String,
    pub value: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaMetadataResponse {
    pub container: String,
    pub fields: Vec<MediaMetadataField>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MsgAttachment {
    pub filename: String,
    pub mime: String,
    pub size: usize,
    pub data_b64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MsgEmailResponse {
    pub subject: String,
    pub from: String,
    pub to: String,
    pub cc: String,
    pub date: String,
    pub body_text: String,
    pub body_html: String,
    pub attachments: Vec<MsgAttachment>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedOoxmlStreams {
    pub encryption_info_b64: String,
    pub encrypted_package_b64: String,
}

fn read_u16(b: &[u8], off: usize, le: bool) -> Option<u16> {
    let sl: [u8; 2] = b.get(off..off + 2)?.try_into().ok()?;
    Some(if le { u16::from_le_bytes(sl) } else { u16::from_be_bytes(sl) })
}

fn read_u32(b: &[u8], off: usize, le: bool) -> Option<u32> {
    let sl: [u8; 4] = b.get(off..off + 4)?.try_into().ok()?;
    Some(if le { u32::from_le_bytes(sl) } else { u32::from_be_bytes(sl) })
}

fn parse_jpeg_exif(buf: &[u8], fields: &mut Vec<MediaMetadataField>) {
    let mut pos = 2usize;
    while pos + 4 <= buf.len() {
        if buf[pos] != 0xFF {
            break;
        }
        let marker = buf[pos + 1];
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if marker == 0x00 || (0xD0..=0xD8).contains(&marker) {
            pos += 2;
            continue;
        }
        let seg_len = u16::from_be_bytes([buf[pos + 2], buf[pos + 3]]) as usize;
        if seg_len < 2 || pos + 2 + seg_len > buf.len() {
            break;
        }
        let seg = &buf[pos + 4..pos + 2 + seg_len];
        if (marker == 0xC0 || marker == 0xC2) && seg.len() >= 5 {
            let h = u16::from_be_bytes([seg[1], seg[2]]);
            let w = u16::from_be_bytes([seg[3], seg[4]]);
            fields.push(MediaMetadataField { key: "Dimensions".into(), value: format!("{} × {}", w, h) });
        }
        if marker == 0xE1 && seg.starts_with(b"Exif\0\0") {
            let tiff = &seg[6..];
            if tiff.len() >= 8 {
                let le = match &tiff[0..2] {
                    b"II" => true,
                    b"MM" => false,
                    _ => { pos += 2 + seg_len; continue; }
                };
                if let Some(ifd0_off) = read_u32(tiff, 4, le).map(|v| v as usize) {
                    let mut sub_exif_off = None;
                    parse_tiff_ifd(tiff, ifd0_off, le, fields, &mut sub_exif_off);
                    if let Some(eo) = sub_exif_off {
                        parse_tiff_ifd(tiff, eo, le, fields, &mut None);
                    }
                }
            }
        }
        pos += 2 + seg_len;
    }
}

fn parse_tiff_ifd(
    tiff: &[u8],
    ifd_off: usize,
    le: bool,
    fields: &mut Vec<MediaMetadataField>,
    exif_ptr: &mut Option<usize>,
) {
    let Some(count) = read_u16(tiff, ifd_off, le).map(|v| v as usize) else { return };
    for i in 0..count.min(64) {
        let e = ifd_off + 2 + i * 12;
        let Some(tag) = read_u16(tiff, e, le) else { break };
        let Some(typ) = read_u16(tiff, e + 2, le) else { break };
        let Some(cnt) = read_u32(tiff, e + 4, le).map(|v| v as usize) else { break };
        let Some(val_off) = read_u32(tiff, e + 8, le) else { break };

        if tag == 0x8769 {
            if let Some(slot) = exif_ptr.as_mut() {
                // Only set if caller provided Some-target
                let _ = slot;
            }
            // handled via parameter below
        }

        let label = match tag {
            0x010F => Some("Camera Make"),
            0x0110 => Some("Camera Model"),
            0x0112 => Some("Orientation"),
            0x0131 => Some("Software"),
            0x0132 => Some("Date / Time"),
            0x829A => Some("Exposure Time"),
            0x829D => Some("F-Number"),
            0x8827 => Some("ISO"),
            0x9003 => Some("Date Taken"),
            0x920A => Some("Focal Length"),
            0xA002 => Some("EXIF Width"),
            0xA003 => Some("EXIF Height"),
            _ => None,
        };

        if tag == 0x8769 && exif_ptr.is_none() {
            *exif_ptr = Some(val_off as usize);
            continue;
        }
        let Some(lbl) = label else { continue };

        let val_str = match typ {
            2 => {
                // ASCII
                let raw = if cnt <= 4 {
                    tiff.get(e + 8..e + 8 + cnt)
                } else {
                    tiff.get(val_off as usize..(val_off as usize).saturating_add(cnt))
                };
                raw.map(|s| String::from_utf8_lossy(s).trim_end_matches('\0').trim().to_string())
            }
            3 => read_u16(tiff, e + 8, le).map(|v| v.to_string()),
            4 => Some(val_off.to_string()),
            5 => {
                let off = val_off as usize;
                let num = read_u32(tiff, off, le);
                let den = read_u32(tiff, off + 4, le);
                match (num, den) {
                    (Some(n), Some(d)) if d > 0 => {
                        if tag == 0x829A && n < d {
                            Some(format!("{}/{} s", n, d))
                        } else if tag == 0x829D {
                            Some(format!("f/{:.1}", (n as f64) / (d as f64)))
                        } else if tag == 0x920A {
                            Some(format!("{:.1} mm", (n as f64) / (d as f64)))
                        } else {
                            Some(format!("{:.2}", (n as f64) / (d as f64)))
                        }
                    }
                    _ => None,
                }
            }
            _ => None,
        };

        if let Some(v) = val_str.filter(|s| !s.is_empty()) {
            fields.push(MediaMetadataField { key: lbl.into(), value: v });
        }
    }
}

fn parse_id3v2_text(frame: &[u8]) -> Option<String> {
    if frame.is_empty() {
        return None;
    }
    let enc = frame[0];
    let body = &frame[1..];
    let s = match enc {
        1 | 2 => {
            let slice = body.strip_prefix(&[0xFF, 0xFE]).or_else(|| body.strip_prefix(&[0xFE, 0xFF])).unwrap_or(body);
            let (cow, _, _) = UTF_16LE.decode(slice);
            cow.into_owned()
        }
        _ => String::from_utf8_lossy(body).into_owned(),
    };
    let clean = s.trim_end_matches('\0').trim().to_string();
    if clean.is_empty() { None } else { Some(clean) }
}

pub fn inspect_media_metadata(file_path: &str) -> Result<MediaMetadataResponse, String> {
    let mut file = File::open(file_path).map_err(|e| e.to_string())?;
    let total_len = file.metadata().map_err(|e| e.to_string())?.len();
    let probe_len = (total_len as usize).min(MAX_PROBE_CAP);
    let mut buf = vec![0u8; probe_len];
    if probe_len > 0 {
        file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    }

    let mut fields = Vec::new();
    let mut container = "Media File".to_string();

    if buf.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) && buf.len() >= 29 {
        container = "PNG Image".into();
        let w = u32::from_be_bytes([buf[16], buf[17], buf[18], buf[19]]);
        let h = u32::from_be_bytes([buf[20], buf[21], buf[22], buf[23]]);
        fields.push(MediaMetadataField { key: "Dimensions".into(), value: format!("{} × {}", w, h) });
        fields.push(MediaMetadataField { key: "Bit Depth".into(), value: format!("{}", buf[24]) });
    } else if buf.starts_with(&[0xFF, 0xD8, 0xFF]) {
        container = "JPEG Image".into();
        parse_jpeg_exif(&buf, &mut fields);
    } else if buf.starts_with(b"RIFF") && buf.len() >= 44 && &buf[8..12] == b"WAVE" {
        container = "WAV Audio".into();
        if &buf[12..16] == b"fmt " {
            let channels = u16::from_le_bytes([buf[22], buf[23]]);
            let sample_rate = u32::from_le_bytes([buf[24], buf[25], buf[26], buf[27]]);
            let byte_rate = u32::from_le_bytes([buf[28], buf[29], buf[30], buf[31]]);
            let bps = u16::from_le_bytes([buf[34], buf[35]]);
            fields.push(MediaMetadataField { key: "Channels".into(), value: format!("{}", channels) });
            fields.push(MediaMetadataField { key: "Sample Rate".into(), value: format!("{} Hz", sample_rate) });
            fields.push(MediaMetadataField { key: "Bit Depth".into(), value: format!("{}-bit", bps) });
            if byte_rate > 0 && total_len > 44 {
                let secs = (total_len - 44) as f64 / (byte_rate as f64);
                fields.push(MediaMetadataField { key: "Duration".into(), value: format!("{:.1} s", secs) });
            }
        }
    } else if buf.starts_with(b"fLaC") && buf.len() >= 42 {
        container = "FLAC Lossless Audio".into();
        let block_type = buf[4] & 0x7F;
        if block_type == 0 {
            let sr = ((buf[18] as u32) << 12) | ((buf[19] as u32) << 4) | ((buf[20] as u32) >> 4);
            let ch = ((buf[20] >> 1) & 0x07) + 1;
            let bps = (((buf[20] & 1) << 4) | (buf[21] >> 4)) + 1;
            let samples = (((buf[21] as u64) & 0x0F) << 32)
                | ((buf[22] as u64) << 24)
                | ((buf[23] as u64) << 16)
                | ((buf[24] as u64) << 8)
                | (buf[25] as u64);
            fields.push(MediaMetadataField { key: "Channels".into(), value: format!("{}", ch) });
            fields.push(MediaMetadataField { key: "Sample Rate".into(), value: format!("{} Hz", sr) });
            fields.push(MediaMetadataField { key: "Bit Depth".into(), value: format!("{}-bit", bps) });
            if sr > 0 && samples > 0 {
                fields.push(MediaMetadataField { key: "Duration".into(), value: format!("{:.1} s", (samples as f64) / (sr as f64)) });
            }
        }
    } else if buf.starts_with(b"ID3") && buf.len() >= 10 {
        container = "MP3 Audio (ID3v2)".into();
        let tag_sz = (((buf[6] as usize) & 0x7F) << 21)
            | (((buf[7] as usize) & 0x7F) << 14)
            | (((buf[8] as usize) & 0x7F) << 7)
            | ((buf[9] as usize) & 0x7F);
        let limit = (10 + tag_sz).min(buf.len());
        let mut p = 10usize;
        while p + 10 <= limit {
            let id = &buf[p..p + 4];
            if id == [0, 0, 0, 0] { break; }
            let sz = u32::from_be_bytes([buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]]) as usize;
            if sz == 0 || p + 10 + sz > limit { break; }
            let lbl = match id {
                b"TIT2" => Some("Title"),
                b"TPE1" => Some("Artist"),
                b"TALB" => Some("Album"),
                b"TYER" | b"TDRC" => Some("Year"),
                b"TCON" => Some("Genre"),
                _ => None,
            };
            if let Some(k) = lbl {
                if let Some(v) = parse_id3v2_text(&buf[p + 10..p + 10 + sz]) {
                    fields.push(MediaMetadataField { key: k.into(), value: v });
                }
            }
            p += 10 + sz;
        }
    } else if buf.len() >= 12 && &buf[4..8] == b"ftyp" {
        let brand = String::from_utf8_lossy(&buf[8..12]).trim().to_string();
        container = format!("ISO BMFF / MP4 ({})", brand);
        fields.push(MediaMetadataField { key: "Brand".into(), value: brand });
        for (codec_tag, label) in [
            (b"avc1", "H.264 / AVC Video"),
            (b"hvc1", "H.265 / HEVC Video"),
            (b"hev1", "H.265 / HEVC Video"),
            (b"vp09", "VP9 Video"),
            (b"av01", "AV1 Video"),
            (b"mp4a", "AAC Audio"),
        ] {
            if buf.windows(4).any(|w| w == codec_tag) {
                fields.push(MediaMetadataField { key: "Codec".into(), value: label.into() });
            }
        }
        if let Some(idx) = buf.windows(4).position(|w| w == b"mvhd") {
            let base = idx + 4;
            if base + 20 < buf.len() {
                let ver = buf[base];
                let (ts, dur) = if ver == 0 && base + 20 <= buf.len() {
                    let ts = u32::from_be_bytes([buf[base + 12], buf[base + 13], buf[base + 14], buf[base + 15]]) as u64;
                    let dur = u32::from_be_bytes([buf[base + 16], buf[base + 17], buf[base + 18], buf[base + 19]]) as u64;
                    (ts, dur)
                } else if ver == 1 && base + 32 <= buf.len() {
                    let ts = u32::from_be_bytes([buf[base + 20], buf[base + 21], buf[base + 22], buf[base + 23]]) as u64;
                    let dur = u64::from_be_bytes(buf[base + 24..base + 32].try_into().unwrap_or([0; 8]));
                    (ts, dur)
                } else {
                    (0, 0)
                };
                if ts > 0 && dur > 0 {
                    fields.push(MediaMetadataField { key: "Duration".into(), value: format!("{:.1} s", (dur as f64) / (ts as f64)) });
                }
            }
        }
    } else if buf.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        container = "Matroska / WebM Video".into();
        for codec in ["V_VP9", "V_VP8", "V_AV1", "V_MPEG4/ISO/AVC", "V_MPEGH/ISO/HEVC", "A_OPUS", "A_VORBIS", "A_AAC", "A_FLAC"] {
            if buf.windows(codec.len()).any(|w| w == codec.as_bytes()) {
                fields.push(MediaMetadataField { key: "Track Codec".into(), value: codec.into() });
            }
        }
    } else if buf.starts_with(b"OggS") {
        container = "Ogg Media Container".into();
    }

    if fields.is_empty() {
        fields.push(MediaMetadataField { key: "Size".into(), value: format!("{} bytes", total_len) });
    }
    Ok(MediaMetadataResponse { container, fields })
}

pub fn is_ole2_encrypted_ooxml(file_path: &std::path::Path) -> bool {
    let Ok(f) = File::open(file_path) else { return false };
    let Ok(comp) = CompoundFile::open(f) else { return false };
    comp.exists("/EncryptionInfo") && comp.exists("/EncryptedPackage")
}

pub fn is_ole2_outlook_msg(file_path: &std::path::Path) -> bool {
    let Ok(f) = File::open(file_path) else { return false };
    let Ok(comp) = CompoundFile::open(f) else { return false };
    comp.walk().any(|e| e.name().starts_with("__substg1.0_"))
}

pub fn read_encrypted_ooxml_streams(file_path: &str) -> Result<EncryptedOoxmlStreams, String> {
    let f = File::open(file_path).map_err(|e| e.to_string())?;
    let mut comp = CompoundFile::open(f).map_err(|e| format!("Invalid encrypted Office container: {}", e))?;

    let mut info = Vec::new();
    comp.open_stream("/EncryptionInfo")
        .map_err(|e| format!("Missing EncryptionInfo stream: {}", e))?
        .take(MAX_READ_CAP as u64)
        .read_to_end(&mut info)
        .map_err(|e| e.to_string())?;

    let mut pkg = Vec::new();
    comp.open_stream("/EncryptedPackage")
        .map_err(|e| format!("Missing EncryptedPackage stream: {}", e))?
        .take(MAX_READ_CAP as u64)
        .read_to_end(&mut pkg)
        .map_err(|e| e.to_string())?;

    Ok(EncryptedOoxmlStreams {
        encryption_info_b64: B64.encode(&info),
        encrypted_package_b64: B64.encode(&pkg),
    })
}

fn read_cfb_stream_bytes<R: Read + Seek>(comp: &mut CompoundFile<R>, path: &str) -> Option<Vec<u8>> {
    let s = comp.open_stream(path).ok()?;
    let mut out = Vec::new();
    s.take(MAX_READ_CAP as u64).read_to_end(&mut out).ok()?;
    Some(out)
}

fn decode_mapi_string(comp: &mut CompoundFile<File>, prefix: &str, prop_hex: &str) -> Option<String> {
    let p_u16 = format!("{}/__substg1.0_{}001F", prefix, prop_hex);
    if let Some(raw) = read_cfb_stream_bytes(comp, &p_u16) {
        let (cow, _, _) = UTF_16LE.decode(&raw);
        let s = cow.trim_end_matches('\0').trim().to_string();
        if !s.is_empty() {
            return Some(s);
        }
    }
    let p_ansi = format!("{}/__substg1.0_{}001E", prefix, prop_hex);
    if let Some(raw) = read_cfb_stream_bytes(comp, &p_ansi) {
        let s = String::from_utf8_lossy(&raw).trim_end_matches('\0').trim().to_string();
        if !s.is_empty() {
            return Some(s);
        }
    }
    None
}

pub fn parse_msg_file(file_path: &str) -> Result<MsgEmailResponse, String> {
    let f = File::open(file_path).map_err(|e| e.to_string())?;
    let mut comp = CompoundFile::open(f).map_err(|e| format!("Invalid Outlook .msg file: {}", e))?;

    let subject = decode_mapi_string(&mut comp, "", "0037").unwrap_or_else(|| "(No Subject)".into());
    let sender_name = decode_mapi_string(&mut comp, "", "0C1A").unwrap_or_default();
    let sender_email = decode_mapi_string(&mut comp, "", "0C1F").or_else(|| decode_mapi_string(&mut comp, "", "0065")).unwrap_or_default();
    let from = match (sender_name.is_empty(), sender_email.is_empty()) {
        (false, false) => format!("{} <{}>", sender_name, sender_email),
        (false, true) => sender_name,
        (true, false) => sender_email,
        (true, true) => "(Unknown Sender)".into(),
    };
    let to = decode_mapi_string(&mut comp, "", "0E04").unwrap_or_default();
    let cc = decode_mapi_string(&mut comp, "", "0E03").unwrap_or_default();
    let date = decode_mapi_string(&mut comp, "", "0047").unwrap_or_default();
    let body_text = decode_mapi_string(&mut comp, "", "1000").unwrap_or_default();

    let body_html = if let Some(raw) = read_cfb_stream_bytes(&mut comp, "/__substg1.0_10130102") {
        String::from_utf8_lossy(&raw).into_owned()
    } else {
        decode_mapi_string(&mut comp, "", "1013").unwrap_or_default()
    };

    let attach_dirs: Vec<String> = comp
        .walk()
        .filter(|e| e.is_storage() && e.name().starts_with("__attach_version1.0_"))
        .map(|e| format!("/{}", e.name()))
        .collect();

    let mut attachments = Vec::new();
    for dir in attach_dirs {
        let Some(data) = read_cfb_stream_bytes(&mut comp, &format!("{}/__substg1.0_37010102", dir)) else {
            continue;
        };
        let filename = decode_mapi_string(&mut comp, &dir, "3707")
            .or_else(|| decode_mapi_string(&mut comp, &dir, "3704"))
            .unwrap_or_else(|| "attachment.bin".into());
        let mime = decode_mapi_string(&mut comp, &dir, "370E")
            .unwrap_or_else(|| "application/octet-stream".into());
        let size = data.len();
        attachments.push(MsgAttachment {
            filename,
            mime,
            size,
            data_b64: B64.encode(&data),
        });
    }

    Ok(MsgEmailResponse {
        subject,
        from,
        to,
        cc,
        date,
        body_text,
        body_html,
        attachments,
    })
}
