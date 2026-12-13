import JSZip from 'jszip';
import mammoth from 'mammoth';
import * as XLSX from 'xlsx';
import DOMPurify from 'dompurify';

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
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'base', 'meta'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur', 'srcdoc']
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

export function parseSpreadsheetBytes(bytes, formatLabel = 'Spreadsheet') {
  try {
    const wb = XLSX.read(bytes, { type: 'array', cellDates: true });
    const sheets = wb.SheetNames.map(name => {
      const ws = wb.Sheets[name];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      const totalRows = rows.length;
      const cappedRows = rows.slice(0, 5000).map(r =>
        r.map(cell => (cell instanceof Date ? cell.toISOString().slice(0, 19).replace('T', ' ') : String(cell ?? '')))
      );
      return { name, totalRows, truncated: totalRows > 5000, rows: cappedRows };
    });
    return { viewer: 'spreadsheet', formatLabel, sheets };
  } catch {
    throw new Error('Unable to read spreadsheet: This spreadsheet file appears to be corrupted or uses an unsupported format.');
  }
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
    return parseSpreadsheetBytes(bytes, ext === '.ods' ? 'OpenDocument Spreadsheet (.ods)' : 'Excel Workbook');
  }

  if (ext === '.pptx' || zip.file('ppt/presentation.xml')) {
    try {
      const slideFiles = Object.keys(zip.files)
        .filter(name => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
        .sort((a, b) => parseInt(a.match(/slide(\d+)\.xml/i)[1], 10) - parseInt(b.match(/slide(\d+)\.xml/i)[1], 10));

      const slides = [];
      for (const sp of slideFiles) {
        const xml = await zip.file(sp).async('string');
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
          const nXml = await zip.file(np).async('string');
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
      const mimeVal = mimeFile ? (await mimeFile.async('string')).trim() : '';
      if (mimeVal.includes('spreadsheet')) {
        return parseSpreadsheetBytes(bytes, 'OpenDocument Spreadsheet (.ods)');
      }
      if (zip.file('content.xml')) {
        const xml = await zip.file('content.xml').async('string');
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
      const containerXml = await zip.file('META-INF/container.xml').async('string');
      const rootMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
      if (rootMatch) {
        const opfPath = rootMatch[1];
        const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '.';
        const opfXml = await zip.file(opfPath).async('string');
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
          const fullPath = opfDir === '.' ? href : `${opfDir}/${href}`.replace(/\/+/g, '/');
          const cf = zip.file(fullPath);
          if (!cf) continue;
          const rawHtml = await cf.async('string');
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
