/* Pure-JS RFC 5322 Email (.eml) & Mailbox (.mbox) Parser + Tracking Pixel Stripper */
import { sanitizeHtml } from './parsers.js';

function decodeRfc2047(str) {
  return String(str || '').replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_, charset, enc, payload) => {
    try {
      let bytes;
      if (enc.toUpperCase() === 'B') {
        const bin = atob(payload);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else {
        const qp = payload.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
        bytes = new Uint8Array(qp.length);
        for (let i = 0; i < qp.length; i++) bytes[i] = qp.charCodeAt(i) & 0xff;
      }
      return new TextDecoder(charset.toLowerCase(), { fatal: false }).decode(bytes);
    } catch {
      return payload;
    }
  });
}

function decodeQuotedPrintableBytes(raw) {
  const clean = raw.replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(clean.slice(i + 1, i + 3))) {
      out.push(parseInt(clean.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      out.push(clean.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function decodeBase64Bytes(raw) {
  const clean = raw.replace(/\s+/g, '');
  try {
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return new Uint8Array(0);
  }
}

function splitHeadersAndBody(raw) {
  const normalized = String(raw || '').replace(/\r\n/g, '\n');
  const idx = normalized.indexOf('\n\n');
  if (idx === -1) return { headerText: normalized, bodyText: '' };
  return {
    headerText: normalized.slice(0, idx),
    bodyText: normalized.slice(idx + 2)
  };
}

function parseHeaders(headerText) {
  const unfolded = headerText.replace(/\n[ \t]+/g, ' ');
  const map = {};
  for (const line of unfolded.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = decodeRfc2047(line.slice(colon + 1).trim());
    map[key] = map[key] ? `${map[key]}, ${val}` : val;
  }
  return map;
}

function extractParam(headerVal, paramName) {
  const re = new RegExp(`(?:^|;)\\s*${paramName}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i');
  const m = String(headerVal || '').match(re);
  return m ? (m[1] ?? m[2] ?? '') : '';
}

function bytesToString(bytes, charset = 'utf-8') {
  try {
    return new TextDecoder(charset.toLowerCase(), { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

function parseMimeEntity(rawEntity) {
  const { headerText, bodyText } = splitHeadersAndBody(rawEntity);
  const headers = parseHeaders(headerText);
  const ct = headers['content-type'] || 'text/plain; charset=utf-8';
  const mimeType = ct.split(';')[0].trim().toLowerCase() || 'text/plain';
  const charset = extractParam(ct, 'charset') || 'utf-8';
  const boundary = extractParam(ct, 'boundary');
  const cte = (headers['content-transfer-encoding'] || '').trim().toLowerCase();
  const disp = headers['content-disposition'] || '';
  const filename = extractParam(disp, 'filename') || extractParam(ct, 'name');
  const contentId = (headers['content-id'] || '').replace(/^<|>$/g, '');

  const out = {
    headers,
    textBodies: [],
    htmlBodies: [],
    attachments: [],
    cidMap: new Map()
  };

  if (mimeType.startsWith('multipart/') && boundary) {
    const delim = `--${boundary}`;
    const parts = bodyText.split(delim);
    for (let i = 1; i < parts.length; i++) {
      let part = parts[i];
      if (part.startsWith('--')) break;
      if (part.startsWith('\n')) part = part.slice(1);
      const sub = parseMimeEntity(part);
      out.textBodies.push(...sub.textBodies);
      out.htmlBodies.push(...sub.htmlBodies);
      out.attachments.push(...sub.attachments);
      for (const [k, v] of sub.cidMap.entries()) out.cidMap.set(k, v);
    }
    return out;
  }

  let rawBytes;
  if (cte === 'base64') rawBytes = decodeBase64Bytes(bodyText);
  else if (cte === 'quoted-printable') rawBytes = decodeQuotedPrintableBytes(bodyText);
  else rawBytes = new TextEncoder().encode(bodyText);

  const isAttachment = /^attachment/i.test(disp) || (filename && mimeType !== 'text/plain' && mimeType !== 'text/html');
  if (isAttachment || (!mimeType.startsWith('text/') && rawBytes.length > 0)) {
    const name = filename || `part_${contentId || 'file'}`;
    if (contentId && mimeType.startsWith('image/')) {
      let bin = '';
      for (let i = 0; i < rawBytes.length; i++) bin += String.fromCharCode(rawBytes[i]);
      out.cidMap.set(contentId, `data:${mimeType};base64,${btoa(bin)}`);
    }
    out.attachments.push({
      filename: name,
      mime: mimeType,
      size: rawBytes.length,
      bytes: rawBytes
    });
    return out;
  }

  const decoded = bytesToString(rawBytes, charset);
  if (mimeType === 'text/html') out.htmlBodies.push(decoded);
  else out.textBodies.push(decoded);
  return out;
}

export function sanitizeEmailHtml(rawHtml, cidMap = null) {
  let s = String(rawHtml || '');
  if (cidMap) {
    s = s.replace(/src\s*=\s*["']cid:([^"']+)["']/gi, (m, cid) => {
      const dataUrl = cidMap.get(cid);
      return dataUrl ? `src="${dataUrl}"` : 'data-blocked-cid="1"';
    });
  }
  // Strip external remote URLs (tracking pixels / beacons), protocol-relative //, srcset, and script blocks
  s = s.replace(/\b(src|srcset|poster|background)\s*=\s*(?:"(?:https?:)?\/\/[^"]*"|'(?:https?:)?\/\/[^']*'|(?:https?:)?\/\/[^\s>]+)/gi, 'data-blocked-external="1"');
  s = s.replace(/<script\b[\s\S]*?<\/script>/gi, '');
  return sanitizeHtml(s);
}

export function parseEmlMessage(rawText) {
  const parsed = parseMimeEntity(rawText);
  const h = parsed.headers;
  return {
    subject: h['subject'] || '(No Subject)',
    from: h['from'] || '(Unknown Sender)',
    to: h['to'] || '',
    cc: h['cc'] || '',
    date: h['date'] || '',
    bodyText: parsed.textBodies.join('\n\n'),
    bodyHtml: sanitizeEmailHtml(parsed.htmlBodies.join('\n'), parsed.cidMap),
    attachments: parsed.attachments
  };
}

export function parseEmailOrMbox(rawText, ext = '.eml') {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n');
  if (ext === '.mbox') {
    const chunks = normalized.split(/^From [^\n]*\n/m).filter(c => c.trim().length > 0);
    if (chunks.length > 0) {
      return chunks.slice(0, 300).map(parseEmlMessage);
    }
  }
  return [parseEmlMessage(normalized)];
}
