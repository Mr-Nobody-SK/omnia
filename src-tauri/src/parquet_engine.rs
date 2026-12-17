use flate2::read::GzDecoder;
use serde::Serialize;
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

const MAX_FOOTER_BYTES: usize = 32 * 1024 * 1024;
const MAX_PAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_PREVIEW_ROWS: usize = 300;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParquetColumnSchema {
    pub name: String,
    pub path: String,
    pub physical_type: String,
    pub logical_type: String,
    pub repetition: String,
    pub codec: String,
    pub compressed_size: u64,
    pub uncompressed_size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParquetRowGroupSummary {
    pub index: usize,
    pub num_rows: i64,
    pub total_byte_size: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParquetInspectResponse {
    pub version: i32,
    pub num_rows: i64,
    pub created_by: Option<String>,
    pub row_groups: Vec<ParquetRowGroupSummary>,
    pub columns: Vec<ParquetColumnSchema>,
    pub preview_headers: Vec<String>,
    pub preview_rows: Vec<Vec<String>>,
    pub preview_note: Option<String>,
}

struct CompactReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> CompactReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn read_u8(&mut self) -> Result<u8, String> {
        if self.pos >= self.buf.len() {
            return Err("Unexpected EOF in Parquet Thrift metadata".into());
        }
        let b = self.buf[self.pos];
        self.pos += 1;
        Ok(b)
    }

    fn read_bytes(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.pos.saturating_add(n) > self.buf.len() {
            return Err("Out-of-bounds read in Parquet Thrift metadata".into());
        }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }

    fn read_varint(&mut self) -> Result<u64, String> {
        let mut res: u64 = 0;
        let mut shift = 0u32;
        for _ in 0..10 {
            let b = self.read_u8()?;
            res |= ((b & 0x7f) as u64) << shift;
            if (b & 0x80) == 0 {
                return Ok(res);
            }
            shift += 7;
        }
        Err("Thrift varint overflow".into())
    }

    fn read_zigzag_i32(&mut self) -> Result<i32, String> {
        let n = self.read_varint()? as u32;
        Ok(((n >> 1) as i32) ^ (-((n & 1) as i32)))
    }

    fn read_zigzag_i64(&mut self) -> Result<i64, String> {
        let n = self.read_varint()?;
        Ok(((n >> 1) as i64) ^ (-((n & 1) as i64)))
    }

    fn read_binary(&mut self) -> Result<&'a [u8], String> {
        let len = self.read_varint()? as usize;
        self.read_bytes(len)
    }

    fn read_string(&mut self) -> Result<String, String> {
        let bytes = self.read_binary()?;
        Ok(String::from_utf8_lossy(bytes).into_owned())
    }

    fn read_field_header(&mut self, last_field_id: &mut i16) -> Result<Option<(i16, u8)>, String> {
        let b = self.read_u8()?;
        if b == 0 {
            return Ok(None);
        }
        let delta = (b >> 4) as i16;
        let ftype = b & 0x0f;
        let fid = if delta == 0 {
            self.read_zigzag_i32()? as i16
        } else {
            *last_field_id + delta
        };
        *last_field_id = fid;
        Ok(Some((fid, ftype)))
    }

    fn skip_type(&mut self, t: u8) -> Result<(), String> {
        match t {
            1 | 2 | 3 => {
                // bool true / bool false (in field header) or i8
                if t == 3 {
                    let _ = self.read_u8()?;
                }
                Ok(())
            }
            4 | 5 | 6 => {
                let _ = self.read_varint()?;
                Ok(())
            }
            7 => {
                let _ = self.read_bytes(8)?;
                Ok(())
            }
            8 => {
                let _ = self.read_binary()?;
                Ok(())
            }
            9 | 10 => {
                let header = self.read_u8()?;
                let mut count = (header >> 4) as usize;
                let elem_type = header & 0x0f;
                if count == 15 {
                    count = self.read_varint()? as usize;
                }
                for _ in 0..count {
                    self.skip_list_elem(elem_type)?;
                }
                Ok(())
            }
            11 => {
                let count = self.read_varint()? as usize;
                if count > 0 {
                    let kv = self.read_u8()?;
                    let kt = kv >> 4;
                    let vt = kv & 0x0f;
                    for _ in 0..count {
                        self.skip_list_elem(kt)?;
                        self.skip_list_elem(vt)?;
                    }
                }
                Ok(())
            }
            12 => {
                let mut last = 0i16;
                while let Some((_, ft)) = self.read_field_header(&mut last)? {
                    self.skip_type(ft)?;
                }
                Ok(())
            }
            _ => Err(format!("Unsupported Thrift compact type {}", t)),
        }
    }

    fn skip_list_elem(&mut self, t: u8) -> Result<(), String> {
        match t {
            1 | 2 | 3 => {
                let _ = self.read_u8()?;
                Ok(())
            }
            _ => self.skip_type(t),
        }
    }

    fn read_list_header(&mut self) -> Result<(usize, u8), String> {
        let h = self.read_u8()?;
        let mut count = (h >> 4) as usize;
        let elem_type = h & 0x0f;
        if count == 15 {
            count = self.read_varint()? as usize;
        }
        Ok((count, elem_type))
    }
}

fn physical_type_name(code: i32) -> &'static str {
    match code {
        0 => "BOOLEAN",
        1 => "INT32",
        2 => "INT64",
        3 => "INT96",
        4 => "FLOAT",
        5 => "DOUBLE",
        6 => "BYTE_ARRAY",
        7 => "FIXED_LEN_BYTE_ARRAY",
        _ => "UNKNOWN",
    }
}

fn converted_type_name(code: i32) -> &'static str {
    match code {
        0 => "UTF8",
        1 => "MAP",
        2 => "MAP_KEY_VALUE",
        3 => "LIST",
        4 => "ENUM",
        5 => "DECIMAL",
        6 => "DATE",
        7 => "TIME_MILLIS",
        8 => "TIME_MICROS",
        9 => "TIMESTAMP_MILLIS",
        10 => "TIMESTAMP_MICROS",
        11 => "UINT_8",
        12 => "UINT_16",
        13 => "UINT_32",
        14 => "UINT_64",
        15 => "INT_8",
        16 => "INT_16",
        17 => "INT_32",
        18 => "INT_64",
        19 => "JSON",
        20 => "BSON",
        21 => "INTERVAL",
        _ => "",
    }
}

fn repetition_name(code: i32) -> &'static str {
    match code {
        0 => "REQUIRED",
        1 => "OPTIONAL",
        2 => "REPEATED",
        _ => "OPTIONAL",
    }
}

fn codec_name(code: i32) -> &'static str {
    match code {
        0 => "UNCOMPRESSED",
        1 => "SNAPPY",
        2 => "GZIP",
        3 => "LZO",
        4 => "BROTLI",
        5 => "LZ4",
        6 => "ZSTD",
        7 => "LZ4_RAW",
        _ => "UNKNOWN",
    }
}

#[derive(Clone)]
struct SchemaElemRaw {
    name: String,
    phys_type: Option<i32>,
    type_length: Option<i32>,
    repetition: Option<i32>,
    num_children: Option<i32>,
    converted_type: Option<i32>,
    logical_type: Option<String>,
}

#[derive(Clone)]
struct ColumnChunkMeta {
    path_in_schema: Vec<String>,
    phys_type: i32,
    codec: i32,
    num_values: i64,
    total_compressed_size: i64,
    total_uncompressed_size: i64,
    data_page_offset: i64,
    dictionary_page_offset: Option<i64>,
}

struct RowGroupRaw {
    num_rows: i64,
    total_byte_size: i64,
    columns: Vec<ColumnChunkMeta>,
}

fn parse_logical_type(r: &mut CompactReader) -> Result<String, String> {
    let mut last = 0i16;
    let mut label = String::new();
    while let Some((fid, ft)) = r.read_field_header(&mut last)? {
        if ft == 12 {
            let mut inner_last = 0i16;
            while let Some((_, ift)) = r.read_field_header(&mut inner_last)? {
                r.skip_type(ift)?;
            }
            label = match fid {
                1 => "STRING".into(),
                2 => "MAP".into(),
                3 => "LIST".into(),
                4 => "ENUM".into(),
                5 => "DECIMAL".into(),
                6 => "DATE".into(),
                7 => "TIME".into(),
                8 => "TIMESTAMP".into(),
                10 => "INTEGER".into(),
                11 => "NULL".into(),
                12 => "JSON".into(),
                13 => "BSON".into(),
                14 => "UUID".into(),
                15 => "FLOAT16".into(),
                _ => format!("LOGICAL({})", fid),
            };
        } else {
            r.skip_type(ft)?;
        }
    }
    Ok(label)
}

fn parse_schema_element(r: &mut CompactReader) -> Result<SchemaElemRaw, String> {
    let mut elem = SchemaElemRaw {
        name: String::new(),
        phys_type: None,
        type_length: None,
        repetition: None,
        num_children: None,
        converted_type: None,
        logical_type: None,
    };
    let mut last = 0i16;
    while let Some((fid, ft)) = r.read_field_header(&mut last)? {
        match fid {
            1 => elem.phys_type = Some(r.read_zigzag_i32()?),
            2 => elem.type_length = Some(r.read_zigzag_i32()?),
            3 => elem.repetition = Some(r.read_zigzag_i32()?),
            4 => elem.name = r.read_string()?,
            5 => elem.num_children = Some(r.read_zigzag_i32()?),
            6 => elem.converted_type = Some(r.read_zigzag_i32()?),
            10 => elem.logical_type = Some(parse_logical_type(r)?),
            _ => r.skip_type(ft)?,
        }
    }
    Ok(elem)
}

fn parse_column_chunk(r: &mut CompactReader) -> Result<ColumnChunkMeta, String> {
    let mut out = ColumnChunkMeta {
        path_in_schema: Vec::new(),
        phys_type: -1,
        codec: 0,
        num_values: 0,
        total_compressed_size: 0,
        total_uncompressed_size: 0,
        data_page_offset: 0,
        dictionary_page_offset: None,
    };
    let mut last = 0i16;
    while let Some((fid, ft)) = r.read_field_header(&mut last)? {
        if fid == 3 && ft == 12 {
            // ColumnMetaData
            let mut m_last = 0i16;
            while let Some((mfid, mft)) = r.read_field_header(&mut m_last)? {
                match mfid {
                    1 => out.phys_type = r.read_zigzag_i32()?,
                    3 => {
                        let (cnt, _) = r.read_list_header()?;
                        for _ in 0..cnt {
                            out.path_in_schema.push(r.read_string()?);
                        }
                    }
                    4 => out.codec = r.read_zigzag_i32()?,
                    5 => out.num_values = r.read_zigzag_i64()?,
                    6 => out.total_uncompressed_size = r.read_zigzag_i64()?,
                    7 => out.total_compressed_size = r.read_zigzag_i64()?,
                    9 => out.data_page_offset = r.read_zigzag_i64()?,
                    11 => out.dictionary_page_offset = Some(r.read_zigzag_i64()?),
                    _ => r.skip_type(mft)?,
                }
            }
        } else {
            r.skip_type(ft)?;
        }
    }
    Ok(out)
}

fn parse_row_group(r: &mut CompactReader) -> Result<RowGroupRaw, String> {
    let mut rg = RowGroupRaw {
        num_rows: 0,
        total_byte_size: 0,
        columns: Vec::new(),
    };
    let mut last = 0i16;
    while let Some((fid, ft)) = r.read_field_header(&mut last)? {
        match fid {
            1 => {
                let (cnt, _) = r.read_list_header()?;
                for _ in 0..cnt {
                    rg.columns.push(parse_column_chunk(r)?);
                }
            }
            2 => rg.total_byte_size = r.read_zigzag_i64()?,
            3 => rg.num_rows = r.read_zigzag_i64()?,
            _ => r.skip_type(ft)?,
        }
    }
    Ok(rg)
}

fn assign_schema_paths(elems: &[SchemaElemRaw]) -> Vec<(String, &SchemaElemRaw)> {
    let mut out = Vec::new();
    let mut stack: Vec<(String, i32)> = Vec::new();
    for (idx, elem) in elems.iter().enumerate() {
        let mut path = String::new();
        if idx > 0 {
            let mut parts: Vec<String> = stack.iter().skip(1).map(|(n, _)| n.clone()).collect();
            parts.push(elem.name.clone());
            path = parts.join(".");
        }
        if let Some(top) = stack.last_mut() {
            top.1 -= 1;
        }
        if let Some(nc) = elem.num_children {
            if nc > 0 {
                stack.push((elem.name.clone(), nc));
            }
        } else if elem.phys_type.is_some() {
            out.push((path, elem));
        }
        while let Some(top) = stack.last() {
            if top.1 <= 0 {
                stack.pop();
            } else {
                break;
            }
        }
    }
    out
}

fn decode_plain_values(
    data: &[u8],
    phys_type: i32,
    type_length: Option<i32>,
    num_values: usize,
) -> Option<Vec<String>> {
    let mut out = Vec::with_capacity(num_values.min(MAX_PREVIEW_ROWS));
    let cap = num_values.min(MAX_PREVIEW_ROWS);
    let mut pos = 0usize;
    match phys_type {
        0 => {
            // BOOLEAN bit-packed LSB first
            for i in 0..cap {
                let byte_idx = i / 8;
                if byte_idx >= data.len() {
                    return None;
                }
                let bit = (data[byte_idx] >> (i % 8)) & 1;
                out.push(if bit == 1 { "true".into() } else { "false".into() });
            }
        }
        1 => {
            for _ in 0..cap {
                if pos + 4 > data.len() {
                    return None;
                }
                let v = i32::from_le_bytes(data[pos..pos + 4].try_into().ok()?);
                pos += 4;
                out.push(v.to_string());
            }
        }
        2 => {
            for _ in 0..cap {
                if pos + 8 > data.len() {
                    return None;
                }
                let v = i64::from_le_bytes(data[pos..pos + 8].try_into().ok()?);
                pos += 8;
                out.push(v.to_string());
            }
        }
        4 => {
            for _ in 0..cap {
                if pos + 4 > data.len() {
                    return None;
                }
                let v = f32::from_le_bytes(data[pos..pos + 4].try_into().ok()?);
                pos += 4;
                out.push(format!("{}", v));
            }
        }
        5 => {
            for _ in 0..cap {
                if pos + 8 > data.len() {
                    return None;
                }
                let v = f64::from_le_bytes(data[pos..pos + 8].try_into().ok()?);
                pos += 8;
                out.push(format!("{}", v));
            }
        }
        6 => {
            for _ in 0..cap {
                if pos + 4 > data.len() {
                    return None;
                }
                let len = u32::from_le_bytes(data[pos..pos + 4].try_into().ok()?) as usize;
                pos += 4;
                if pos + len > data.len() {
                    return None;
                }
                let slice = &data[pos..pos + len];
                pos += len;
                out.push(String::from_utf8_lossy(slice).into_owned());
            }
        }
        7 => {
            let flen = type_length.unwrap_or(0) as usize;
            if flen == 0 {
                return None;
            }
            for _ in 0..cap {
                if pos + flen > data.len() {
                    return None;
                }
                let slice = &data[pos..pos + flen];
                pos += flen;
                out.push(format!("0x{}", slice.iter().map(|b| format!("{:02x}", b)).collect::<String>()));
            }
        }
        _ => return None,
    }
    Some(out)
}

fn try_decode_first_data_page(
    file: &mut File,
    chunk: &ColumnChunkMeta,
    repetition: i32,
    type_length: Option<i32>,
) -> Option<Vec<String>> {
    // Only decode REQUIRED PLAIN UNCOMPRESSED/GZIP v1 DataPages cleanly without needing RLE/Snappy/Zstd crates
    if repetition != 0 {
        return None;
    }
    if chunk.codec != 0 && chunk.codec != 2 {
        return None;
    }
    if chunk.dictionary_page_offset.is_some() || chunk.data_page_offset <= 0 {
        return None;
    }
    let read_cap = (chunk.total_compressed_size.max(0) as usize).min(MAX_PAGE_BYTES);
    if read_cap < 8 {
        return None;
    }
    file.seek(SeekFrom::Start(chunk.data_page_offset as u64)).ok()?;
    let mut buf = vec![0u8; read_cap];
    let n = file.read(&mut buf).ok()?;
    buf.truncate(n);

    let mut r = CompactReader::new(&buf);
    let mut page_type = -1i32;
    let mut uncomp_sz = 0i32;
    let mut comp_sz = 0i32;
    let mut num_vals = 0i32;
    let mut encoding = -1i32;
    let mut last = 0i16;
    while let Some((fid, ft)) = r.read_field_header(&mut last).ok()? {
        match fid {
            1 => page_type = r.read_zigzag_i32().ok()?,
            2 => uncomp_sz = r.read_zigzag_i32().ok()?,
            3 => comp_sz = r.read_zigzag_i32().ok()?,
            5 if ft == 12 => {
                let mut p_last = 0i16;
                while let Some((pfid, pft)) = r.read_field_header(&mut p_last).ok()? {
                    match pfid {
                        1 => num_vals = r.read_zigzag_i32().ok()?,
                        2 => encoding = r.read_zigzag_i32().ok()?,
                        _ => r.skip_type(pft).ok()?,
                    }
                }
            }
            _ => r.skip_type(ft).ok()?,
        }
    }
    if page_type != 0 || encoding != 0 || num_vals <= 0 || comp_sz <= 0 || uncomp_sz <= 0 {
        return None;
    }
    let payload_end = r.pos.checked_add(comp_sz as usize)?;
    if payload_end > buf.len() || (uncomp_sz as usize) > MAX_PAGE_BYTES {
        return None;
    }
    let raw_payload = &buf[r.pos..payload_end];
    let decoded_buf: Vec<u8>;
    let plain_slice = if chunk.codec == 2 {
        let gz = GzDecoder::new(raw_payload);
        let mut out = Vec::new();
        gz.take((MAX_PAGE_BYTES as u64) + 1).read_to_end(&mut out).ok()?;
        if out.len() > MAX_PAGE_BYTES {
            return None;
        }
        decoded_buf = out;
        &decoded_buf
    } else {
        raw_payload
    };
    decode_plain_values(plain_slice, chunk.phys_type, type_length, num_vals as usize)
}

pub fn inspect_parquet_file(file_path: &str) -> Result<ParquetInspectResponse, String> {
    let mut file = File::open(file_path).map_err(|e| format!("Cannot open Parquet file: {}", e))?;
    let total_len = file.metadata().map_err(|e| e.to_string())?.len();
    if total_len < 12 {
        return Err("File is too small to be a valid Parquet file.".into());
    }
    let mut head = [0u8; 4];
    file.read_exact(&mut head).map_err(|e| e.to_string())?;
    if &head != b"PAR1" {
        return Err("Missing PAR1 header magic bytes.".into());
    }

    file.seek(SeekFrom::End(-8)).map_err(|e| e.to_string())?;
    let mut tail = [0u8; 8];
    file.read_exact(&mut tail).map_err(|e| e.to_string())?;
    if &tail[4..8] != b"PAR1" {
        return Err("Missing trailing PAR1 footer magic bytes (file may be truncated).".into());
    }
    let footer_len = u32::from_le_bytes(tail[0..4].try_into().unwrap()) as usize;
    if footer_len == 0 || footer_len > MAX_FOOTER_BYTES || (footer_len as u64) + 12 > total_len {
        return Err("Parquet footer length is invalid or exceeds safety cap.".into());
    }

    file.seek(SeekFrom::End(-8 - (footer_len as i64))).map_err(|e| e.to_string())?;
    let mut footer = vec![0u8; footer_len];
    file.read_exact(&mut footer).map_err(|e| e.to_string())?;

    let mut r = CompactReader::new(&footer);
    let mut version = 1i32;
    let mut num_rows = 0i64;
    let mut created_by: Option<String> = None;
    let mut schema_raw: Vec<SchemaElemRaw> = Vec::new();
    let mut row_groups_raw: Vec<RowGroupRaw> = Vec::new();

    let mut last = 0i16;
    while let Some((fid, ft)) = r.read_field_header(&mut last)? {
        match fid {
            1 => version = r.read_zigzag_i32()?,
            2 => {
                let (cnt, _) = r.read_list_header()?;
                for _ in 0..cnt {
                    schema_raw.push(parse_schema_element(&mut r)?);
                }
            }
            3 => num_rows = r.read_zigzag_i64()?,
            4 => {
                let (cnt, _) = r.read_list_header()?;
                for _ in 0..cnt {
                    row_groups_raw.push(parse_row_group(&mut r)?);
                }
            }
            6 => created_by = Some(r.read_string()?),
            _ => r.skip_type(ft)?,
        }
    }

    let leaf_schemas = assign_schema_paths(&schema_raw);
    let mut chunk_stats: HashMap<String, &ColumnChunkMeta> = HashMap::new();
    let mut comp_totals: HashMap<String, (u64, u64)> = HashMap::new();
    for rg in &row_groups_raw {
        for c in &rg.columns {
            let key = c.path_in_schema.join(".");
            chunk_stats.entry(key.clone()).or_insert(c);
            let entry = comp_totals.entry(key).or_insert((0, 0));
            entry.0 = entry.0.saturating_add(c.total_compressed_size.max(0) as u64);
            entry.1 = entry.1.saturating_add(c.total_uncompressed_size.max(0) as u64);
        }
    }

    let mut columns = Vec::new();
    let mut preview_headers = Vec::new();
    let mut col_previews: Vec<Option<Vec<String>>> = Vec::new();
    let first_rg = row_groups_raw.first();

    for (path, elem) in &leaf_schemas {
        let stat = chunk_stats.get(path);
        let (comp_sz, uncomp_sz) = comp_totals.get(path).copied().unwrap_or((0, 0));
        let phys = elem.phys_type.or_else(|| stat.map(|s| s.phys_type)).unwrap_or(-1);
        let logical = elem
            .logical_type
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| elem.converted_type.map(|c| converted_type_name(c).to_string()))
            .unwrap_or_default();
        let rep = elem.repetition.unwrap_or(1);
        columns.push(ParquetColumnSchema {
            name: elem.name.clone(),
            path: path.clone(),
            physical_type: physical_type_name(phys).into(),
            logical_type: if logical.is_empty() { "—".into() } else { logical },
            repetition: repetition_name(rep).into(),
            codec: stat.map(|s| codec_name(s.codec)).unwrap_or("—").into(),
            compressed_size: comp_sz,
            uncompressed_size: uncomp_sz,
        });
        preview_headers.push(path.clone());
        let decoded = first_rg.and_then(|rg| {
            rg.columns
                .iter()
                .find(|c| c.path_in_schema.join(".") == *path)
                .and_then(|chunk| try_decode_first_data_page(&mut file, chunk, rep, elem.type_length))
        });
        col_previews.push(decoded);
    }

    let row_groups = row_groups_raw
        .iter()
        .enumerate()
        .map(|(i, rg)| ParquetRowGroupSummary {
            index: i + 1,
            num_rows: rg.num_rows,
            total_byte_size: rg.total_byte_size,
        })
        .collect();

    let max_preview = col_previews
        .iter()
        .filter_map(|opt| opt.as_ref().map(|v| v.len()))
        .max()
        .unwrap_or(0)
        .min(MAX_PREVIEW_ROWS);

    let mut preview_rows = Vec::new();
    for r_idx in 0..max_preview {
        let mut row = Vec::with_capacity(col_previews.len());
        for col in &col_previews {
            if let Some(vals) = col {
                row.push(vals.get(r_idx).cloned().unwrap_or_default());
            } else {
                row.push("(encoded/compressed)".into());
            }
        }
        preview_rows.push(row);
    }

    let preview_note = if max_preview == 0 && num_rows > 0 {
        Some("Schema and row-group metadata loaded. Row values use dictionary/RLE or Snappy/Zstd page encoding; see Schema tab for full column details.".into())
    } else if col_previews.iter().any(|c| c.is_none()) && max_preview > 0 {
        Some("Showing decoded preview rows for PLAIN Uncompressed/GZIP required columns; dictionary/RLE/Snappy/Zstd columns are marked.".into())
    } else {
        None
    };

    Ok(ParquetInspectResponse {
        version,
        num_rows,
        created_by,
        row_groups,
        columns,
        preview_headers,
        preview_rows,
        preview_note,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_varint(mut n: u64, out: &mut Vec<u8>) {
        loop {
            let mut b = (n & 0x7f) as u8;
            n >>= 7;
            if n != 0 {
                b |= 0x80;
            }
            out.push(b);
            if n == 0 {
                break;
            }
        }
    }

    fn encode_zigzag_i32(v: i32, out: &mut Vec<u8>) {
        let zz = ((v << 1) ^ (v >> 31)) as u32;
        encode_varint(zz as u64, out);
    }

    fn encode_zigzag_i64(v: i64, out: &mut Vec<u8>) {
        let zz = ((v << 1) ^ (v >> 63)) as u64;
        encode_varint(zz, out);
    }

    #[test]
    fn test_parquet_metadata_and_plain_preview() {
        // Construct a minimal valid Parquet v1 file with 1 REQUIRED INT32 column "id" (PLAIN, UNCOMPRESSED)
        let mut file_bytes = Vec::new();
        file_bytes.extend_from_slice(b"PAR1");

        // DataPage header at offset 4
        let data_page_offset = file_bytes.len() as i64;
        let plain_payload: Vec<u8> = [10i32, 20i32, 30i32]
            .iter()
            .flat_map(|v| v.to_le_bytes())
            .collect();
        let mut ph = Vec::new();
        // field 1: page_type = 0 (DATA_PAGE), i32 (5)
        ph.push((1 << 4) | 5);
        encode_zigzag_i32(0, &mut ph);
        // field 2: uncompressed_page_size, i32 (5)
        ph.push((1 << 4) | 5);
        encode_zigzag_i32(plain_payload.len() as i32, &mut ph);
        // field 3: compressed_page_size, i32 (5)
        ph.push((1 << 4) | 5);
        encode_zigzag_i32(plain_payload.len() as i32, &mut ph);
        // field 5: data_page_header struct (12), delta=2
        ph.push((2 << 4) | 12);
        // inner field 1: num_values = 3
        ph.push((1 << 4) | 5);
        encode_zigzag_i32(3, &mut ph);
        // inner field 2: encoding = 0 (PLAIN)
        ph.push((1 << 4) | 5);
        encode_zigzag_i32(0, &mut ph);
        ph.push(0); // end data_page_header
        ph.push(0); // end PageHeader
        file_bytes.extend_from_slice(&ph);
        file_bytes.extend_from_slice(&plain_payload);
        let chunk_bytes = (file_bytes.len() as i64) - data_page_offset;

        // Build FileMetaData Thrift Compact bytes
        let mut fm = Vec::new();
        // field 1: version = 1
        fm.push((1 << 4) | 5);
        encode_zigzag_i32(1, &mut fm);
        // field 2: schema list<struct> (2 elements)
        fm.push((1 << 4) | 9);
        fm.push((2 << 4) | 12);
        // elem 0: root schema ("schema", num_children = 1)
        fm.push((4 << 4) | 8);
        encode_varint(6, &mut fm);
        fm.extend_from_slice(b"schema");
        fm.push((1 << 4) | 5);
        encode_zigzag_i32(1, &mut fm);
        fm.push(0);
        // elem 1: column "id" (type=1 INT32, rep=0 REQUIRED, name="id")
        fm.push((1 << 4) | 5);
        encode_zigzag_i32(1, &mut fm);
        fm.push((2 << 4) | 5);
        encode_zigzag_i32(0, &mut fm);
        fm.push((1 << 4) | 8);
        encode_varint(2, &mut fm);
        fm.extend_from_slice(b"id");
        fm.push(0);
        // field 3: num_rows = 3 (i64 = 6)
        fm.push((1 << 4) | 6);
        encode_zigzag_i64(3, &mut fm);
        // field 4: row_groups list<struct> (1 element)
        fm.push((1 << 4) | 9);
        fm.push((1 << 4) | 12);
        // rg field 1: columns list<struct> (1 element)
        fm.push((1 << 4) | 9);
        fm.push((1 << 4) | 12);
        // chunk field 3: meta_data struct (12)
        fm.push((3 << 4) | 12);
        // meta field 1: type = 1 (INT32)
        fm.push((1 << 4) | 5);
        encode_zigzag_i32(1, &mut fm);
        // meta field 3: path_in_schema list<string> (1: "id")
        fm.push((2 << 4) | 9);
        fm.push((1 << 4) | 8);
        encode_varint(2, &mut fm);
        fm.extend_from_slice(b"id");
        // meta field 4: codec = 0
        fm.push((1 << 4) | 5);
        encode_zigzag_i32(0, &mut fm);
        // meta field 5: num_values = 3
        fm.push((1 << 4) | 6);
        encode_zigzag_i64(3, &mut fm);
        // meta field 6: total_uncompressed_size
        fm.push((1 << 4) | 6);
        encode_zigzag_i64(chunk_bytes, &mut fm);
        // meta field 7: total_compressed_size
        fm.push((1 << 4) | 6);
        encode_zigzag_i64(chunk_bytes, &mut fm);
        // meta field 9: data_page_offset
        fm.push((2 << 4) | 6);
        encode_zigzag_i64(data_page_offset, &mut fm);
        fm.push(0); // end meta_data
        fm.push(0); // end ColumnChunk
        // rg field 2: total_byte_size
        fm.push((1 << 4) | 6);
        encode_zigzag_i64(chunk_bytes, &mut fm);
        // rg field 3: num_rows = 3
        fm.push((1 << 4) | 6);
        encode_zigzag_i64(3, &mut fm);
        fm.push(0); // end RowGroup
        fm.push(0); // end FileMetaData

        let footer_len = (fm.len() as u32).to_le_bytes();
        file_bytes.extend_from_slice(&fm);
        file_bytes.extend_from_slice(&footer_len);
        file_bytes.extend_from_slice(b"PAR1");

        let tmp = std::env::temp_dir().join("omnia_parquet_test.parquet");
        std::fs::write(&tmp, &file_bytes).unwrap();
        let res = inspect_parquet_file(tmp.to_str().unwrap()).unwrap();
        let _ = std::fs::remove_file(&tmp);

        assert_eq!(res.num_rows, 3);
        assert_eq!(res.columns.len(), 1);
        assert_eq!(res.columns[0].name, "id");
        assert_eq!(res.columns[0].physical_type, "INT32");
        assert_eq!(res.preview_rows, vec![vec!["10"], vec!["20"], vec!["30"]]);
    }
}
