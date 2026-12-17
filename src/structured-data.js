/* Pure-JS Structured Data Parser & Pretty-Printer (JSON / YAML / XML / TOML) */
const MAX_DEPTH = 64;

function isSafeObjKey(key) {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"')
      ? inner.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      : inner.replace(/''/g, "'");
  }
  if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

function stripInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function splitTopLevel(str, sep = ',') {
  const parts = [];
  let cur = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && str[i - 1] !== '\\') inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === sep && depth === 0) {
        if (cur.trim() !== '') parts.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim() !== '') parts.push(cur.trim());
  return parts;
}

function parseInlineValue(raw) {
  const s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    return splitTopLevel(s.slice(1, -1)).map(parseInlineValue);
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {};
    for (const part of splitTopLevel(s.slice(1, -1))) {
      const idx = part.indexOf(':');
      const eq = part.indexOf('=');
      const splitAt = idx !== -1 && (eq === -1 || idx < eq) ? idx : eq;
      if (splitAt > 0) {
        const k = String(parseScalar(part.slice(0, splitAt)));
        if (!isSafeObjKey(k)) continue;
        obj[k] = parseInlineValue(part.slice(splitAt + 1));
      }
    }
    return obj;
  }
  return parseScalar(s);
}

export function parseYamlLight(text) {
  const rawLines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const lines = [];
  for (const l of rawLines) {
    const clean = stripInlineComment(l);
    if (!clean.trim() || clean.trim() === '---' || clean.trim() === '...') continue;
    const indent = clean.match(/^ */)[0].length;
    lines.push({ indent, text: clean.trim() });
  }
  if (lines.length === 0) return {};

  let idx = 0;
  function parseBlock(minIndent, depth = 0) {
    if (depth > MAX_DEPTH) {
      throw new Error(`YAML nesting exceeds maximum safe depth (${MAX_DEPTH}).`);
    }
    if (idx >= lines.length) return null;
    if (lines[idx].text.startsWith('- ') || lines[idx].text === '-') {
      const arr = [];
      while (idx < lines.length && lines[idx].indent === minIndent && (lines[idx].text.startsWith('- ') || lines[idx].text === '-')) {
        const afterDash = lines[idx].text.slice(1).trim();
        idx++;
        if (!afterDash) {
          if (idx < lines.length && lines[idx].indent > minIndent) {
            arr.push(parseBlock(lines[idx].indent, depth + 1));
          } else {
            arr.push(null);
          }
        } else if (/^[^'"{}\[\]]+:\s*(?:.*)?$/.test(afterDash) && !afterDash.startsWith('http')) {
          const colon = afterDash.indexOf(':');
          const k = String(parseScalar(afterDash.slice(0, colon)));
          const rest = afterDash.slice(colon + 1).trim();
          const obj = {};
          if (isSafeObjKey(k)) {
            if (rest) {
              obj[k] = parseInlineValue(rest);
            } else if (idx < lines.length && lines[idx].indent > minIndent + 1) {
              obj[k] = parseBlock(lines[idx].indent, depth + 1);
            } else {
              obj[k] = null;
            }
          }
          if (idx < lines.length && lines[idx].indent > minIndent && !lines[idx].text.startsWith('- ')) {
            const extra = parseBlock(lines[idx].indent, depth + 1);
            if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
              for (const [ek, ev] of Object.entries(extra)) {
                if (isSafeObjKey(ek)) obj[ek] = ev;
              }
            }
          }
          arr.push(obj);
        } else {
          arr.push(parseInlineValue(afterDash));
        }
      }
      return arr;
    }

    const obj = {};
    while (idx < lines.length && lines[idx].indent >= minIndent) {
      if (lines[idx].indent > minIndent) break;
      const t = lines[idx].text;
      if (t.startsWith('- ') || t === '-') break;
      const colon = t.indexOf(':');
      if (colon === -1) {
        idx++;
        continue;
      }
      const key = String(parseScalar(t.slice(0, colon)));
      const valPart = t.slice(colon + 1).trim();
      idx++;
      if (valPart === '|' || valPart === '>') {
        const blockLines = [];
        const baseInd = idx < lines.length ? lines[idx].indent : minIndent + 2;
        while (idx < lines.length && lines[idx].indent >= baseInd) {
          blockLines.push(lines[idx].text);
          idx++;
        }
        if (isSafeObjKey(key)) obj[key] = blockLines.join(valPart === '|' ? '\n' : ' ');
      } else if (valPart) {
        if (isSafeObjKey(key)) obj[key] = parseInlineValue(valPart);
      } else if (idx < lines.length && lines[idx].indent > minIndent) {
        const child = parseBlock(lines[idx].indent, depth + 1);
        if (isSafeObjKey(key)) obj[key] = child;
      } else {
        if (isSafeObjKey(key)) obj[key] = null;
      }
    }
    return obj;
  }

  return parseBlock(lines[0].indent);
}

export function parseTomlLight(text) {
  const src = String(text || '').replace(/\r\n/g, '\n');
  const root = {};
  let current = root;

  const ensurePath = (parts, isArrayTable) => {
    let target = root;
    for (let i = 0; i < parts.length; i++) {
      const k = parts[i];
      if (!isSafeObjKey(k)) return null;
      const last = i === parts.length - 1;
      if (last && isArrayTable) {
        if (!Object.prototype.hasOwnProperty.call(target, k) || !Array.isArray(target[k])) target[k] = [];
        const nextObj = {};
        target[k].push(nextObj);
        return nextObj;
      }
      if (Object.prototype.hasOwnProperty.call(target, k) && Array.isArray(target[k])) {
        target = target[k][target[k].length - 1];
      } else {
        if (!Object.prototype.hasOwnProperty.call(target, k) || !target[k] || typeof target[k] !== 'object') {
          target[k] = {};
        }
        target = target[k];
      }
    }
    return target;
  };

  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    let line = stripInlineComment(lines[i]).trim();
    if (!line) continue;

    if (line.startsWith('[[') && line.endsWith(']]')) {
      const path = splitTopLevel(line.slice(2, -2), '.').map(p => String(parseScalar(p)));
      current = ensurePath(path, true);
      continue;
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      const path = splitTopLevel(line.slice(1, -1), '.').map(p => String(parseScalar(p)));
      current = ensurePath(path, false);
      continue;
    }

    const eq = line.indexOf('=');
    if (eq > 0 && current) {
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      // Support simple multi-line arrays
      while (val.startsWith('[') && !val.endsWith(']') && i + 1 < lines.length) {
        i++;
        val += ' ' + stripInlineComment(lines[i]).trim();
      }
      const keyParts = splitTopLevel(key, '.').map(p => String(parseScalar(p)));
      if (keyParts.some(p => !isSafeObjKey(p))) continue;
      let tgt = current;
      for (let k = 0; k < keyParts.length - 1; k++) {
        if (!Object.prototype.hasOwnProperty.call(tgt, keyParts[k]) || !tgt[keyParts[k]] || typeof tgt[keyParts[k]] !== 'object') {
          tgt[keyParts[k]] = {};
        }
        tgt = tgt[keyParts[k]];
      }
      tgt[keyParts[keyParts.length - 1]] = parseInlineValue(val);
    }
  }
  return root;
}

function xmlNodeToTree(node, depth = 0) {
  if (depth > MAX_DEPTH) {
    throw new Error(`XML nesting exceeds maximum safe depth (${MAX_DEPTH}).`);
  }
  if (node.nodeType === 3) {
    const t = node.nodeValue.trim();
    return t ? t : null;
  }
  if (node.nodeType !== 1) return null;
  const attrs = {};
  for (const attr of Array.from(node.attributes || [])) {
    const attrKey = `@${attr.name}`;
    if (isSafeObjKey(attrKey)) attrs[attrKey] = attr.value;
  }
  const children = [];
  let textVal = '';
  for (const ch of Array.from(node.childNodes || [])) {
    if (ch.nodeType === 3 || ch.nodeType === 4) {
      const t = ch.nodeValue.trim();
      if (t) textVal += (textVal ? ' ' : '') + t;
    } else if (ch.nodeType === 1) {
      children.push({ tag: ch.tagName, value: xmlNodeToTree(ch, depth + 1) });
    }
  }
  if (children.length === 0 && Object.keys(attrs).length === 0) {
    return textVal || '';
  }
  const out = { ...attrs };
  if (textVal) out['#text'] = textVal;
  for (const c of children) {
    if (!isSafeObjKey(c.tag)) continue;
    if (Object.prototype.hasOwnProperty.call(out, c.tag)) {
      if (!Array.isArray(out[c.tag])) out[c.tag] = [out[c.tag]];
      out[c.tag].push(c.value);
    } else {
      out[c.tag] = c.value;
    }
  }
  return out;
}

function prettyPrintXmlNode(node, indent = 0) {
  if (indent > MAX_DEPTH) {
    throw new Error(`XML nesting exceeds maximum safe depth (${MAX_DEPTH}).`);
  }
  const pad = '  '.repeat(indent);
  if (node.nodeType === 3 || node.nodeType === 4) {
    const t = node.nodeValue.trim();
    return t ? `${pad}${t}` : '';
  }
  if (node.nodeType === 8) return `${pad}<!--${node.nodeValue}-->`;
  if (node.nodeType !== 1) return '';
  const attrs = Array.from(node.attributes || [])
    .map(a => ` ${a.name}="${a.value.replace(/"/g, '&quot;')}"`)
    .join('');
  const elChildren = Array.from(node.childNodes || []).filter(c => c.nodeType === 1 || c.nodeType === 8 || (c.nodeType === 3 && c.nodeValue.trim()));
  if (elChildren.length === 0) return `${pad}<${node.tagName}${attrs}/>`;
  if (elChildren.length === 1 && elChildren[0].nodeType === 3) {
    return `${pad}<${node.tagName}${attrs}>${elChildren[0].nodeValue.trim()}</${node.tagName}>`;
  }
  const inner = elChildren.map(c => prettyPrintXmlNode(c, indent + 1)).filter(Boolean).join('\n');
  return `${pad}<${node.tagName}${attrs}>\n${inner}\n${pad}</${node.tagName}>`;
}

function toYamlString(val, indent = 0) {
  const pad = '  '.repeat(indent);
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  if (typeof val === 'string') {
    if (val.includes('\n') || val === '' || /[:#\[\]{},&*!|>'"%@`]/.test(val)) {
      return JSON.stringify(val);
    }
    return val;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return '[]';
    return val
      .map(item => {
        if (item && typeof item === 'object') {
          const inner = toYamlString(item, indent + 1).replace(/^\s+/, '');
          return `${pad}- ${inner}`;
        }
        return `${pad}- ${toYamlString(item, indent + 1)}`;
      })
      .join('\n');
  }
  const entries = Object.entries(val);
  if (entries.length === 0) return '{}';
  return entries
    .map(([k, v]) => {
      const safeKey = /^[A-Za-z0-9_.-]+$/.test(k) ? k : JSON.stringify(k);
      if (v && typeof v === 'object' && (!Array.isArray(v) || v.length > 0)) {
        return `${pad}${safeKey}:\n${toYamlString(v, indent + 1)}`;
      }
      return `${pad}${safeKey}: ${toYamlString(v, indent + 1)}`;
    })
    .join('\n');
}

export function detectStructuredFormat(meta, resp) {
  const ext = String(meta?.extension || '').toLowerCase();
  if (resp?.kind === 'json' || ext === '.json' || ext === '.jsonl' || ext === '.ndjson') return 'json';
  if (ext === '.yaml' || ext === '.yml') return 'yaml';
  if (ext === '.xml' || ext === '.svg' || ext === '.xsd' || ext === '.xsl' || ext === '.plist' || ext === '.csproj') return 'xml';
  if (ext === '.toml') return 'toml';
  return null;
}

export function parseStructuredData(text, format) {
  const src = String(text || '').trim();
  if (!src) return { format, data: {}, prettyText: '' };

  if (format === 'json') {
    try {
      const data = JSON.parse(src);
      return { format: 'json', data, prettyText: JSON.stringify(data, null, 2) };
    } catch {
      // Support NDJSON / JSONL
      const lines = src.split(/\r?\n/).filter(l => l.trim());
      if (lines.length > 1) {
        const arr = lines.map(l => JSON.parse(l));
        return { format: 'json', data: arr, prettyText: JSON.stringify(arr, null, 2) };
      }
      throw new Error('Invalid JSON syntax');
    }
  }

  if (format === 'xml') {
    const doc = new DOMParser().parseFromString(src, 'application/xml');
    const errNode = doc.querySelector('parsererror');
    if (errNode) {
      throw new Error(errNode.textContent?.trim() || 'Malformed XML');
    }
    const root = doc.documentElement;
    return {
      format: 'xml',
      data: { [root.tagName]: xmlNodeToTree(root) },
      prettyText: prettyPrintXmlNode(root, 0)
    };
  }

  if (format === 'yaml') {
    const data = parseYamlLight(src);
    return { format: 'yaml', data, prettyText: toYamlString(data, 0) };
  }

  if (format === 'toml') {
    const data = parseTomlLight(src);
    return { format: 'toml', data, prettyText: JSON.stringify(data, null, 2) };
  }

  return null;
}

export function formatStructuredPath(parts, format) {
  if (format === 'xml') {
    if (parts.length === 0) return '/';
    return (
      '/' +
      parts
        .map(p => {
          if (typeof p === 'number') return `[${p + 1}]`;
          if (String(p).startsWith('@')) return p;
          return p;
        })
        .join('/')
        .replace(/\/\[/g, '[')
    );
  }
  let out = '$';
  for (const p of parts) {
    if (typeof p === 'number') out += `[${p}]`;
    else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(p))) out += `.${p}`;
    else out += `[${JSON.stringify(String(p))}]`;
  }
  return out;
}
