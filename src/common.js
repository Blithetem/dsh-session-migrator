import { stat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, normalize, resolve } from 'node:path';

export const SESSION_FORMAT_VERSION = 4;

export function defaultCodexDir() {
  return resolve(homedir(), '.codex');
}

export function defaultClaudeDir() {
  return resolve(homedir(), '.claude');
}

export function normalizePathKey(p) {
  if (!p || typeof p !== 'string') return '';
  let s = normalize(p.trim());
  while (s.length > 3 && (s.endsWith('\\') || s.endsWith('/'))) {
    s = s.slice(0, -1);
  }
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

export async function inspectDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string' || !isAbsolute(dirPath.trim())) {
    return { exists: false, canonicalPath: null };
  }
  try {
    const st = await stat(dirPath);
    if (!st.isDirectory()) return { exists: false, canonicalPath: null };
    try {
      const rp = await realpath(dirPath);
      return { exists: true, canonicalPath: rp };
    } catch {
      return { exists: true, canonicalPath: normalize(dirPath) };
    }
  } catch {
    return { exists: false, canonicalPath: null };
  }
}

export function parseTimestampMs(val, fallback = Date.now()) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val > 1e12 ? Math.trunc(val) : Math.trunc(val * 1000);
  }
  if (typeof val === 'string' && val.trim()) {
    const n = Date.parse(val);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

export function normalizeTitle(raw, maxBytes = 120) {
  if (!raw || typeof raw !== 'string') return null;
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  const buf = Buffer.from(collapsed, 'utf8');
  if (buf.length <= maxBytes) return collapsed;
  let out = '';
  let bytes = 0;
  for (const ch of collapsed) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out.trim() || null;
}

export function folderTitle(dirPath) {
  if (!dirPath) return 'Untitled';
  const cleaned = dirPath.replace(/[\\/]+$/, '');
  const name = basename(cleaned);
  return name || cleaned;
}

export function safeJsonParse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function decodeDataUrlImage(url) {
  if (typeof url !== 'string') return null;
  const m = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(url.trim());
  if (!m) return null;
  let mediaType = m[1].toLowerCase();
  if (mediaType === 'image/jpg') mediaType = 'image/jpeg';
  try {
    const data = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    if (data.length === 0) return null;
    return { mediaType, data };
  } catch {
    return null;
  }
}

export function decodeBase64Image(mediaTypeRaw, base64Data) {
  if (typeof base64Data !== 'string' || !base64Data) return null;
  let mediaType = String(mediaTypeRaw || 'image/png').toLowerCase();
  if (mediaType === 'image/jpg') mediaType = 'image/jpeg';
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)) return null;
  try {
    const data = Buffer.from(base64Data, 'base64');
    if (data.length === 0) return null;
    return { mediaType, data };
  } catch {
    return null;
  }
}
