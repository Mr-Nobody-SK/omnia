import JSZip from 'jszip';
import mammoth from 'mammoth';
import * as XLSX from 'xlsx';
import DOMPurify from 'dompurify';

const MAX_JSZIP_ENTRY_BYTES = 128 * 1024 * 1024;

async function readZipEntryTextBounded(zipEntry, label = 'archive entry') {
  if (!zipEntry) return '';
  const declared = Number(zipEntry._data?.uncompressedSize);
  if (Number.isFinite(declared) && declared > MAX_JSZIP_ENTRY_BYTES) {
    throw new Error(`Archive entry "${label}" exceeds 128 MB decompression limit.`);
  }
  const bytes = await zipEntry.async('uint8array');
  if (bytes.byteLength > MAX_JSZIP_ENTRY_BYTES) {
    throw new Error(`Archive entry "${label}" exceeds 128 MB decompression limit.`);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function normalizeEpubPath(baseDir, relHref) {
  const combined = baseDir && baseDir !== '.' ? `${baseDir}/${relHref}` : String(relHref || '');
  const out = [];
  for (const seg of combined.split(/[\\/]+/)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return out.join('/');
}

export function uint8ArrayToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function sanitizeHtml(html) {
  const s = String(html || '');
  if (typeof document === 'undefined') {
    return s;
  }
  return DOMPurify.sanitize(s, {
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'base', 'meta', 'link'],
    FORBID_ATTR: [
      'onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur',
      'srcdoc', 'style', 'formaction', 'xlink:href'
    ],
    ALLOW_UNKNOWN_PROTOCOLS: false
  });
}

function sanitizeParsedOutput(parsed) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  if (typeof parsed.html === 'string') parsed.html = sanitizeHtml(parsed.html);
  if (Array.isArray(parsed.chapters)) {
    for (const ch of parsed.chapters) {
      if (ch && typeof ch.html === 'string') ch.html = sanitizeHtml(ch.html);
    }
  }
  return parsed;
}

export function parseInWorker(action, payload, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./parser-worker.js', import.meta.url), { type: 'module' });
    const reqId = Math.random().toString(36).slice(2);
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate();
      reject(new Error('File parsing timed out after 15s (the file may be corrupted or unusually complex).'));
    }, timeoutMs);

    worker.onmessage = (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      const data = e.data || {};
      if (data.ok) resolve(sanitizeParsedOutput(data.result));
      else reject(new Error(data.error || 'Failed to parse file.'));
    };

    worker.onerror = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      reject(new Error(err?.message || 'Parser worker crashed while reading file.'));
    };

    worker.postMessage({ id: reqId, action, payload });
  });
}

export function stripRtf(rtfText) {
  let out = '';
  let depth = 0;
  let skipGroupDepth = -1;
  const skipDestinations = new Set([
    'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object',
    'header', 'footer', 'headerl', 'headerr', 'headerf',
    'footerl', 'footerr', 'footerf', 'xmlnstbl', 'listtable', 'listoverridetable'
  ]);

  let i = 0;
  while (i < rtfText.length) {
    const ch = rtfText[i];
    if (ch === '{') { depth++; i++; continue; }
    if (ch === '}') {
      if (depth === skipGroupDepth) skipGroupDepth = -1;
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (skipGroupDepth !== -1 && depth >= skipGroupDepth) { i++; continue; }
    if (ch === '\\') {
      i++;
      if (i >= rtfText.length) break;
      const next = rtfText[i];
      if (next === '\\' || next === '{' || next === '}') { out += next; i++; continue; }
      if (next === "'") {
        const code = parseInt(rtfText.slice(i + 1, i + 3), 16);
        if (!Number.isNaN(code)) out += String.fromCharCode(code);
        i += 3;
        continue;
      }
      if (next === '*' && rtfText[i + 1] === '\\') { skipGroupDepth = depth; i += 2; continue; }
      let word = '';
      while (i < rtfText.length && /[a-zA-Z]/.test(rtfText[i])) word += rtfText[i++];
      let param = '';
      if (i < rtfText.length && (rtfText[i] === '-' || /\d/.test(rtfText[i]))) {
        param += rtfText[i++];
        while (i < rtfText.length && /\d/.test(rtfText[i])) param += rtfText[i++];
      }
      if (i < rtfText.length && rtfText[i] === ' ') i++;
      if (skipDestinations.has(word)) skipGroupDepth = depth;
      else if (word === 'par' || word === 'line') out += '\n';
      else if (word === 'tab') out += '\t';
      else if (word === 'u' && param) {
        let code = parseInt(param, 10);
        if (code < 0) code += 65536;
        out += String.fromCharCode(code);
        if (i < rtfText.length && rtfText[i] !== '\\' && rtfText[i] !== '{' && rtfText[i] !== '}') i++;
      }
      continue;
    }
    if (ch !== '\r' && ch !== '\n') out += ch;
    i++;
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function colRefToIndex(ref) {
  const m = String(ref || '').match(/^([A-Za-z]+)/);
  if (!m) return -1;
  const letters = m[1].toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function extractXmlTagText(xml, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'gi');
  const parts = [];
  let m;
  while ((m = re.exec(xml)) !== null) {
    parts.push(decodeXmlEntities(m[1]));
  }
  return parts.join('');
}

function parseSharedStringsXml(xml) {
  const strings = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)(?:<\/si>|$)/gi;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    const inner = m[1];
    if (!inner && m[0].length === 0) break;
    strings.push(extractXmlTagText(inner, 't'));
    if (m.index + m[0].length >= xml.length) break;
  }
  return strings;
}

function parseWorksheetXmlPartial(xml, sharedStrings, maxRows = 5000) {
  const rows = [];
  let totalRows = 0;
  let partialTail = false;
  let errorCells = 0;
  const rowRe = /<row\b([^>]*)>([\s\S]*?)(<\/row>|$)/gi;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null) {
    if (rm[3] !== '</row>') partialTail = true;
    const rowBody = rm[2] || '';
    const cells = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)(?:<\/c>|$))/gi;
    let cm;
    let seqCol = 0;
    while ((cm = cellRe.exec(rowBody)) !== null) {
      let targetCol = seqCol;
      let val = '';
      try {
        const attrs = cm[1] || '';
        const body = cm[2] || '';
        const refM = attrs.match(/\br\s*=\s*["']([^"']+)["']/i);
        const typeM = attrs.match(/\bt\s*=\s*["']([^"']+)["']/i);
        const colIdx = refM ? colRefToIndex(refM[1]) : seqCol;
        targetCol = colIdx >= 0 ? colIdx : seqCol;
        seqCol = targetCol + 1;

        const cellType = typeM ? typeM[1] : '';
        if (cellType === 'inlineStr') {
          val = extractXmlTagText(body, 't');
        } else {
          const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)(?:<\/v>|$)/i);
          const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : '';
          if (cellType === 's') {
            const sIdx = parseInt(rawV, 10);
            if (!Number.isFinite(sIdx) || sIdx < 0 || sIdx >= sharedStrings.length) {
              errorCells++;
              val = '#REF!';
            } else {
              val = sharedStrings[sIdx];
            }
          } else if (cellType === 'b') {
            val = rawV === '1' ? 'TRUE' : rawV === '0' ? 'FALSE' : rawV;
          } else if (cellType === 'e') {
            errorCells++;
            val = rawV || '#REF!';
          } else if (cellType === 'n' || (!cellType && rawV !== '' && /nan/i.test(rawV))) {
            if (rawV !== '' && !Number.isFinite(Number(rawV))) {
              errorCells++;
              val = '#REF!';
            } else {
              val = rawV;
            }
          } else {
            val = rawV;
          }
        }
      } catch {
        errorCells++;
        val = '#REF!';
        seqCol = targetCol + 1;
      }
      if (targetCol < 512) {
        while (cells.length <= targetCol) cells.push('');
        cells[targetCol] = val;
      }
      if (cm.index + cm[0].length >= rowBody.length) break;
    }
    if (cells.length > 0) {
      totalRows++;
      if (rows.length < maxRows) rows.push(cells);
    }
    if (rm.index + rm[0].length >= xml.length) break;
  }
  return { rows, totalRows, truncated: totalRows > maxRows, partialTail, errorCells };
}

async function recoverPartialXlsx(bytes, formatLabel) {
  let zip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    return null;
  }

  let sharedStrings = [];
  const ssFile = zip.file(/^xl\/sharedStrings\.xml$/i)[0];
  if (ssFile) {
    try {
      sharedStrings = parseSharedStringsXml(await readZipEntryTextBounded(ssFile, 'xl/sharedStrings.xml'));
    } catch {
      sharedStrings = [];
    }
  }

  const relTargets = new Map();
  const relsFile = zip.file(/^xl\/_rels\/workbook\.xml\.rels$/i)[0];
  if (relsFile) {
    try {
      const relsXml = await readZipEntryTextBounded(relsFile, 'xl/_rels/workbook.xml.rels');
      const relRe = /<Relationship\b([^>]*)/gi;
      let m;
      while ((m = relRe.exec(relsXml)) !== null) {
        const idM = m[1].match(/\bId\s*=\s*["']([^"']+)["']/i);
        const tgtM = m[1].match(/\bTarget\s*=\s*["']([^"']+)["']/i);
        if (idM && tgtM) {
          const cleanTgt = tgtM[1].replace(/^\/+/, '');
          relTargets.set(idM[1], cleanTgt.startsWith('xl/') ? cleanTgt : `xl/${cleanTgt}`);
        }
      }
    } catch {
      // ignore malformed rels
    }
  }

  const orderedSheets = [];
  const seenPaths = new Set();
  const wbFile = zip.file(/^xl\/workbook\.xml$/i)[0];
  if (wbFile) {
    try {
      const wbXml = await readZipEntryTextBounded(wbFile, 'xl/workbook.xml');
      const shRe = /<sheet\b([^>]*)/gi;
      let m;
      let idx = 1;
      while ((m = shRe.exec(wbXml)) !== null) {
        const nameM = m[1].match(/\bname\s*=\s*["']([^"']+)["']/i);
        const ridM = m[1].match(/\br:id\s*=\s*["']([^"']+)["']/i);
        const path = (ridM && relTargets.get(ridM[1])) || `xl/worksheets/sheet${idx}.xml`;
        if (zip.file(path) && !seenPaths.has(path)) {
          seenPaths.add(path);
          orderedSheets.push({ name: decodeXmlEntities(nameM ? nameM[1] : `Sheet ${idx}`), path });
        }
        idx++;
      }
    } catch {
      // ignore malformed workbook.xml
    }
  }

  const allWs = Object.keys(zip.files)
    .filter(p => /^xl\/worksheets\/[^/]+\.xml$/i.test(p) && !seenPaths.has(p))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  for (const p of allWs) {
    const base = p.split('/').pop().replace(/\.xml$/i, '');
    orderedSheets.push({ name: base, path: p });
  }

  if (orderedSheets.length === 0) return null;

  const sheets = [];
  let totalRecoveredRows = 0;
  let hadPartialTail = false;
  let totalErrorCells = 0;
  for (const item of orderedSheets) {
    const zf = zip.file(item.path);
    if (!zf) continue;
    try {
      const xml = await readZipEntryTextBounded(zf, item.path);
      const parsed = parseWorksheetXmlPartial(xml, sharedStrings, 5000);
      if (parsed.partialTail) hadPartialTail = true;
      totalErrorCells += parsed.errorCells || 0;
      totalRecoveredRows += parsed.rows.length;
      sheets.push({
        name: item.name,
        totalRows: parsed.totalRows,
        truncated: parsed.truncated,
        rows: parsed.rows
      });
    } catch {
      // skip unreadable sheet
    }
  }

  if (sheets.length === 0) return null;

  return {
    viewer: 'spreadsheet',
    formatLabel: `${formatLabel} (Recovered)`,
    sheets,
    recovered: true,
    recoveryWarning: `Partial Recovery Mode: Workbook XML or formatting was damaged${hadPartialTail ? ' (truncated tail salvaged)' : ''}. Recovered ${sheets.length} sheet(s), ${totalRecoveredRows.toLocaleString()} row(s)${totalErrorCells > 0 ? `, ${totalErrorCells} broken cell(s) marked #REF!` : ''}.`
  };
}

export async function parseSpreadsheetBytes(bytes, formatLabel = 'Spreadsheet') {
  try {
    const wb = XLSX.read(bytes, { type: 'array', cellDates: true });
    const sheets = [];
    let sheetFailure = false;
    let totalErrorCells = 0;
    for (const name of wb.SheetNames) {
      try {
        const ws = wb.Sheets[name];
        const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
        const totalRows = rows.length;
        const cappedRows = rows.slice(0, 5000).map(r =>
          r.map(cell => {
            try {
              if (cell instanceof Date) {
                return Number.isNaN(cell.getTime()) ? '#REF!' : cell.toISOString().slice(0, 19).replace('T', ' ');
              }
              if (typeof cell === 'number' && !Number.isFinite(cell)) {
                totalErrorCells++;
                return '#REF!';
              }
              return String(cell ?? '');
            } catch {
              totalErrorCells++;
              return '#REF!';
            }
          })
        );
        sheets.push({ name, totalRows, truncated: totalRows > 5000, rows: cappedRows });
      } catch {
        sheetFailure = true;
      }
    }
    if (sheetFailure || sheets.length === 0) {
      const recovered = await recoverPartialXlsx(bytes, formatLabel);
      if (recovered) {
        if (sheets.length > 0 && recovered.sheets.length < sheets.length) {
          return { viewer: 'spreadsheet', formatLabel: `${formatLabel} (Partial)`, sheets, recovered: true, recoveryWarning: 'Partial Recovery Mode: Some damaged sheets could not be parsed.' };
        }
        return recovered;
      }
    }
    if (sheets.length > 0) {
      return {
        viewer: 'spreadsheet',
        formatLabel,
        sheets,
        recovered: totalErrorCells > 0,
        recoveryWarning: totalErrorCells > 0 ? `Partial Recovery Mode: ${totalErrorCells} broken cell(s) isolated as #REF!.` : null
      };
    }
  } catch {
    const recovered = await recoverPartialXlsx(bytes, formatLabel);
    if (recovered) return recovered;
  }
  throw new Error('Unable to read spreadsheet: This spreadsheet file appears to be corrupted or uses an unsupported format.');
}

export function shouldNeutralizeCell(val) {
  const s = String(val ?? '');
  if (!s) return false;
  if (/^[+-]?\d+(\.\d+)?$/.test(s)) return false;
  if (/^\+[\d\s\-().]{6,20}$/.test(s)) return false;
  if (/^@[A-Za-z0-9_.-]+$/.test(s)) return false;
  if (s.startsWith('=')) return true;
  if (/^[+\-@]/.test(s)) {
    return /^[+\-@]\s*(?:[A-Za-z_][A-Za-z0-9_.]*\s*\(|.*\||.*\d\s*[+\-*/^=<>]|\s*[=(])/.test(s) || /^[+\-@]=/.test(s);
  }
  if (/^[\t\r]/.test(s)) {
    return /^[\t\r]+\s*(?:[=+\-@]|.*\|)/.test(s);
  }
  return false;
}

export function exportTableToCsv(rows, { neutralizeFormulas = true } = {}) {
  return (rows || [])
    .map(r =>
      (r || [])
        .map(cell => {
          let s = String(cell ?? '');
          if (neutralizeFormulas && shouldNeutralizeCell(s)) s = `'${s}`;
          return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(',')
    )
    .join('\r\n');
}

export function exportTableToXlsxBytes(sheetName, rows, { neutralizeFormulas = true } = {}) {
  const wb = XLSX.utils.book_new();
  const safeRows = neutralizeFormulas
    ? (rows || []).map(r => (r || []).map(cell => (shouldNeutralizeCell(cell) ? `'${String(cell)}` : cell)))
    : (rows || []);
  const ws = XLSX.utils.aoa_to_sheet(safeRows);
  const safeName = String(sheetName || 'Sheet1').replace(/[\\/?*\[\]:]/g, '_').slice(0, 31) || 'Sheet1';
  XLSX.utils.book_append_sheet(wb, ws, safeName);
  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  return new Uint8Array(out);
}

export function parseCsvText(text, isTsv = false, maxRows = 5000) {
  try {
    const src = String(text || '');
    const sep = isTsv ? '\t' : ',';
    const rows = [];
    let row = [];
    let cell = '';
    let inQuotes = false;
    let i = 0;
    const len = src.length;
    let truncated = false;

    while (i < len) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (src[i + 1] === '"') {
            cell += '"';
            i += 2;
            continue;
          }
          inQuotes = false;
          i++;
          continue;
        }
        cell += ch;
        i++;
        continue;
      }

      if (ch === '"' && cell.length === 0) {
        inQuotes = true;
        i++;
      } else if (ch === sep) {
        row.push(cell);
        cell = '';
        i++;
      } else if (ch === '\r' || ch === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
        if (ch === '\r' && src[i + 1] === '\n') i += 2;
        else i++;
        if (rows.length >= maxRows) {
          truncated = i < len;
          break;
        }
      } else {
        cell += ch;
        i++;
      }
    }

    if (!truncated && (cell.length > 0 || row.length > 0)) {
      row.push(cell);
      rows.push(row);
    }

    return {
      viewer: 'spreadsheet',
      formatLabel: isTsv ? 'TSV Table' : 'CSV Table',
      sheets: [{ name: 'Sheet1', totalRows: rows.length, truncated, rows }],
      rawText: src
    };
  } catch {
    throw new Error('Unable to parse table: This CSV/TSV file appears to be malformed.');
  }
}

export async function parseZipOrOfficeBytes(bytes, resp) {
  const ext = (resp.meta.extension || '').toLowerCase();
  let zip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new Error('Unable to read document: This file appears to be corrupted or is not a valid archive.');
  }

  if (ext === '.docx' || zip.file('word/document.xml')) {
    const docEntry = zip.file('word/document.xml');
    if (docEntry && Number(docEntry._data?.uncompressedSize) > MAX_JSZIP_ENTRY_BYTES) {
      throw new Error('Archive entry "word/document.xml" exceeds 128 MB decompression limit.');
    }
    try {
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const res = await mammoth.convertToHtml({ arrayBuffer: ab });
      const raw = await mammoth.extractRawText({ arrayBuffer: ab });
      return {
        viewer: 'document-html',
        formatLabel: 'Word Document (.docx)',
        html: sanitizeHtml(res.value),
        plainText: raw.value,
        isDocx: true
      };
    } catch {
      throw new Error('Unable to read document: This Word file appears to be corrupted.');
    }
  }

  if (ext === '.xlsx' || ext === '.xlsm' || ext === '.ods' || zip.file('xl/workbook.xml')) {
    return await parseSpreadsheetBytes(bytes, ext === '.ods' ? 'OpenDocument Spreadsheet (.ods)' : 'Excel Workbook');
  }

  if (ext === '.pptx' || zip.file('ppt/presentation.xml')) {
    try {
      const slideFiles = Object.keys(zip.files)
        .filter(name => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
        .sort((a, b) => parseInt(a.match(/slide(\d+)\.xml/i)[1], 10) - parseInt(b.match(/slide(\d+)\.xml/i)[1], 10));

      const slides = [];
      for (const sp of slideFiles) {
        const xml = await readZipEntryTextBounded(zip.file(sp), sp);
        const num = sp.match(/slide(\d+)\.xml/i)[1];
        const paragraphs = [];
        for (const pXml of (xml.match(/<a:p\b[\s\S]*?<\/a:p>/g) || [])) {
          const texts = (pXml.match(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g) || [])
            .map(t => decodeXmlEntities(t.replace(/^<a:t[^>]*>/, '').replace(/<\/a:t>$/, '')));
          const line = texts.join('').trim();
          if (line) paragraphs.push(line);
        }
        let notes = '';
        const np = `ppt/notesSlides/notesSlide${num}.xml`;
        if (zip.file(np)) {
          const nXml = await readZipEntryTextBounded(zip.file(np), np);
          notes = (nXml.match(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g) || [])
            .map(t => decodeXmlEntities(t.replace(/^<a:t[^>]*>/, '').replace(/<\/a:t>$/, '')))
            .join(' ')
            .trim();
        }
        slides.push({ number: Number(num), paragraphs, notes });
      }
      return { viewer: 'presentation', formatLabel: 'PowerPoint Presentation (.pptx)', slides };
    } catch {
      throw new Error('Unable to read presentation: This PowerPoint file appears to be corrupted.');
    }
  }

  if (ext === '.odt' || ext === '.odp' || zip.file('content.xml')) {
    try {
      const mimeFile = zip.file('mimetype');
      const mimeVal = mimeFile ? (await readZipEntryTextBounded(mimeFile, 'mimetype')).trim() : '';
      if (mimeVal.includes('spreadsheet')) {
        return await parseSpreadsheetBytes(bytes, 'OpenDocument Spreadsheet (.ods)');
      }
      if (zip.file('content.xml')) {
        const xml = await readZipEntryTextBounded(zip.file('content.xml'), 'content.xml');
        const blocks = [];
        for (const tag of (xml.match(/<text:(?:h|p)\b[\s\S]*?<\/text:(?:h|p)>/g) || [])) {
          const clean = decodeXmlEntities(tag.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
          if (clean) blocks.push({ isHeading: tag.startsWith('<text:h'), text: clean });
        }
        if (blocks.length > 0) {
          return {
            viewer: 'document-html',
            formatLabel: ext === '.odp' ? 'OpenDocument Presentation (.odp)' : 'OpenDocument Text (.odt)',
            html: sanitizeHtml(blocks.map(b => (b.isHeading ? `<h2>${escapeHtml(b.text)}</h2>` : `<p>${escapeHtml(b.text)}</p>`)).join('\n')),
            plainText: blocks.map(b => b.text).join('\n\n')
          };
        }
      }
    } catch {
      throw new Error('Unable to read document: This OpenDocument file appears to be corrupted.');
    }
  }

  if (ext === '.epub' || zip.file('META-INF/container.xml')) {
    try {
      const containerXml = await readZipEntryTextBounded(zip.file('META-INF/container.xml'), 'META-INF/container.xml');
      const rootMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
      if (rootMatch) {
        const opfPath = normalizeEpubPath('', rootMatch[1]);
        if (!opfPath || !zip.file(opfPath)) throw new Error('Invalid EPUB OPF path.');
        const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '.';
        const opfXml = await readZipEntryTextBounded(zip.file(opfPath), opfPath);
        const titleMatch = opfXml.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i);
        const bookTitle = titleMatch ? decodeXmlEntities(titleMatch[1].trim()) : 'EPUB Book';

        const manifest = {};
        let m;
        const itemRegex = /<item\b([^>]+)\/?>/gi;
        while ((m = itemRegex.exec(opfXml)) !== null) {
          const idM = m[1].match(/\bid=["']([^"']+)["']/i);
          const hrefM = m[1].match(/\bhref=["']([^"']+)["']/i);
          if (idM && hrefM) manifest[idM[1]] = decodeURIComponent(hrefM[1]);
        }
        const spineIds = [];
        const itemrefRegex = /<itemref\b([^>]+)\/?>/gi;
        while ((m = itemrefRegex.exec(opfXml)) !== null) {
          const idrefM = m[1].match(/\bidref=["']([^"']+)["']/i);
          if (idrefM) spineIds.push(idrefM[1]);
        }

        const chapters = [];
        for (const id of spineIds) {
          const href = manifest[id];
          if (!href) continue;
          const fullPath = normalizeEpubPath(opfDir, href.split('#')[0]);
          if (!fullPath) continue;
          const cf = zip.file(fullPath);
          if (!cf) continue;
          const rawHtml = await readZipEntryTextBounded(cf, fullPath);
          const bodyMatch = rawHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
          const safeBody = sanitizeHtml(bodyMatch ? bodyMatch[1] : rawHtml);
          if (safeBody.replace(/<[^>]+>/g, '').trim()) {
            chapters.push({ title: href, html: safeBody });
          }
        }
        if (chapters.length > 0) {
          return { viewer: 'epub', formatLabel: 'EPUB E-Book', bookTitle, chapters };
        }
      }
    } catch {
      // Fall back to archive listing
    }
  }

  return {
    viewer: 'archive',
    formatLabel: resp.formatLabel || 'Archive',
    entries: resp.entries || []
  };
}

export function extractPageParagraphs(textContent) {
  const items = (textContent.items || []).filter(it => it.str && it.str.trim().length > 0);
  if (items.length === 0) return [];
  const lines = [];
  for (const item of items) {
    const x = item.transform[4];
    const y = item.transform[5];
    const h = Math.max(8, Math.abs(item.transform[3]) || item.height || 12);
    let line = lines.find(l => Math.abs(l.y - y) < h * 0.5);
    if (!line) {
      line = { y, h, parts: [] };
      lines.push(line);
    }
    line.parts.push({ x, str: item.str });
  }
  lines.sort((a, b) => b.y - a.y);
  const formatted = lines.map(l => {
    l.parts.sort((a, b) => a.x - b.x);
    return { y: l.y, h: l.h, text: l.parts.map(p => p.str).join(' ').replace(/\s+/g, ' ').trim() };
  }).filter(l => l.text.length > 0);

  const paras = [];
  let cur = [];
  for (let i = 0; i < formatted.length; i++) {
    if (i > 0 && formatted[i - 1].y - formatted[i].y > Math.max(formatted[i - 1].h, formatted[i].h) * 1.55) {
      paras.push(cur.join('\n'));
      cur = [];
    }
    cur.push(formatted[i].text);
  }
  if (cur.length > 0) paras.push(cur.join('\n'));
  return paras;
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export async function updateDocxWithEdits(origBytes, text, highlights = []) {
  const zip = await JSZip.loadAsync(origBytes);
  const docFile = zip.file('word/document.xml');
  if (!docFile) throw new Error('Invalid Word document: missing word/document.xml');

  const origXml = await docFile.async('string');
  const sectMatch = origXml.match(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/);
  const sectPr = sectMatch ? sectMatch[0] : '';
  const bodyStartMatch = origXml.match(/^([\s\S]*?<w:body\b[^>]*>)/);
  const docPrefix = bodyStartMatch
    ? bodyStartMatch[1]
    : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>';

  const normText = String(text || '').replace(/\r\n/g, '\n');
  const sortedHl = [...(highlights || [])]
    .filter(h => h && h.end > h.start && h.color)
    .sort((a, b) => a.start - b.start);

  const colorRPr = (color) => {
    if (color === 'yellow' || color === 'green' || color === 'red') {
      return `<w:rPr><w:highlight w:val="${color}"/></w:rPr>`;
    }
    if (color === 'purple') {
      return `<w:rPr><w:shd w:val="clear" w:color="auto" w:fill="D8B4FE"/></w:rPr>`;
    }
    return '';
  };

  const buildRunsForRange = (lineStart, lineEnd) => {
    if (lineEnd <= lineStart) return '<w:r><w:t xml:space="preserve"></w:t></w:r>';
    let out = '';
    let cur = lineStart;
    for (const h of sortedHl) {
      if (h.end <= cur) continue;
      if (h.start >= lineEnd) break;
      const s = Math.max(cur, h.start);
      const e = Math.min(lineEnd, h.end);
      if (s > cur) {
        out += `<w:r><w:t xml:space="preserve">${escapeXml(normText.slice(cur, s))}</w:t></w:r>`;
      }
      if (e > s) {
        out += `<w:r>${colorRPr(h.color)}<w:t xml:space="preserve">${escapeXml(normText.slice(s, e))}</w:t></w:r>`;
      }
      cur = Math.max(cur, e);
    }
    if (cur < lineEnd) {
      out += `<w:r><w:t xml:space="preserve">${escapeXml(normText.slice(cur, lineEnd))}</w:t></w:r>`;
    }
    return out;
  };

  const paraXml = [];
  let pos = 0;
  while (pos <= normText.length) {
    const nl = normText.indexOf('\n', pos);
    const end = nl === -1 ? normText.length : nl;
    paraXml.push(`<w:p>${buildRunsForRange(pos, end)}</w:p>`);
    if (nl === -1) break;
    pos = nl + 1;
  }

  const newXml = `${docPrefix}${paraXml.join('')}${sectPr}</w:body></w:document>`;
  zip.file('word/document.xml', newXml);
  return await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}
