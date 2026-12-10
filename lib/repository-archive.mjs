import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { cleanMaterialText } from './materials.mjs';

const unpack = promisify(gunzip);
const MiB = 1024 * 1024;
const utf8 = new TextDecoder('utf-8', {fatal: true});
const excludedDirectory = /^(?:\.git|\.ssh|\.aws|\.gnupg|\.kube|\.terraform|\.cache|\.venv|\.next|node_modules|vendor|dist|build|coverage|target|__pycache__|venv)$/i;
const sensitiveName = /(?:^|[._-])(?:env(?:rc)?|credentials?|secrets?|keystore|id_rsa|id_dsa|id_ecdsa|id_ed25519|private[._-]?key|service[._-]?account|kubeconfig|netrc|npmrc|pypirc|git-credentials)(?:[._-]|$)/i;
const binaryOrGenerated = /(?:\.min\.(?:[cm]?js|css)|\.map|\.(?:exe|dll|so|dylib|class|jar|war|o|a|wasm|png|jpe?g|gif|webp|ico|mp[34]|m4a|mov|avi|pdf|zip|gz|bz2|xz|7z|rar|docx?|xlsx?|pptx?|woff2?|ttf|otf|pfx|p12|pem|key|jks))$/i;
const zeroBlock = Buffer.alloc(512);

function invalidArchive() {
  return Object.assign(new Error('GitHub 仓库快照不完整或格式无法读取，请重新导入。'), {status: 502});
}

function tooLarge(message) {
  return Object.assign(new Error(message + '，本次未导入。'), {status: 413});
}

function availablePath(path) {
  if (!path || path.length > 1024 || /[\\:\x00-\x1f\x7f\ufffd\u202a-\u202e\u2066-\u2069]/.test(path)) return false;
  const parts = path.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || excludedDirectory.test(p) || sensitiveName.test(p))) return false;
  return !binaryOrGenerated.test(parts.at(-1)) && !/(?:^|\/)\.docker\/config\.json$/i.test(path);
}

function field(header, start, length) {
  const bytes = header.subarray(start, start + length);
  const end = bytes.indexOf(0);
  return bytes.toString('utf8', 0, end < 0 ? bytes.length : end);
}

function octal(header, start, length) {
  const value = field(header, start, length).trim();
  if (!/^[0-7]+$/.test(value)) throw invalidArchive();
  return Number.parseInt(value, 8);
}

// PAX record lengths count bytes, including the length field and trailing newline.
function paxFields(data) {
  const result = new Map();
  for (let offset = 0; offset < data.length;) {
    const space = data.indexOf(32, offset);
    if (space < 0 || space - offset > 10) throw invalidArchive();
    const digits = data.toString('ascii', offset, space);
    if (!/^[1-9]\d*$/.test(digits)) throw invalidArchive();
    const end = offset + Number(digits);
    if (end > data.length || end <= space + 2 || data[end - 1] !== 10) throw invalidArchive();
    const eq = data.indexOf(61, space + 1);
    if (eq < 0 || eq >= end - 1) throw invalidArchive();
    const name = data.toString('ascii', space + 1, eq);
    if (name === 'path' || name === 'comment') result.set(name, data.toString('utf8', eq + 1, end - 1));
    offset = end;
  }
  return result;
}

// Read regular-file bytes directly from GitHub's tar stream. Paths are names in
// the index only: links, devices and other special entries are never followed.
export async function readRepositoryArchive(archive, revision) {
  let raw;
  try {
    raw = await unpack(archive, {maxOutputLength: 128 * MiB});
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge('仓库快照展开后超过 128 MiB');
    throw invalidArchive();
  }
  const entries = [];
  const seen = new Set();
  let offset = 0, pendingPath = '', root = '', skipped = 0, total = 0;
  for (;;) {
    if (offset + 512 > raw.length) throw invalidArchive();
    const header = raw.subarray(offset, offset + 512);
    if (header.equals(zeroBlock)) {
      if (offset + 1024 > raw.length || !raw.subarray(offset + 512, offset + 1024).equals(zeroBlock)) throw invalidArchive();
      break;
    }
    const checksum = header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
    if (checksum !== octal(header, 148, 8)) throw invalidArchive();
    const size = octal(header, 124, 12);
    const start = offset + 512;
    offset = start + Math.ceil(size / 512) * 512;
    if (offset > raw.length) throw invalidArchive();
    const data = raw.subarray(start, start + size);
    const type = String.fromCharCode(header[156]);
    if (type === 'x' || type === 'g') {
      const fields = paxFields(data);
      if (type === 'x') pendingPath = fields.get('path') ?? '';
      const comment = fields.get('comment');
      if (type === 'g' && comment && comment !== revision) throw invalidArchive();
      continue;
    }
    if (type === 'L') { pendingPath = field(data, 0, size); continue; }
    if (type === 'K') continue;
    const prefix = field(header, 345, 155);
    const path = pendingPath || (prefix ? prefix + '/' : '') + field(header, 0, 100);
    pendingPath = '';
    const slash = path.indexOf('/');
    if (slash < 1 || (root && root !== path.slice(0, slash))) throw invalidArchive();
    root = path.slice(0, slash);
    const name = path.slice(slash + 1);
    if (type === '5') continue;
    if (!(type === '0' || type === '\0') || !availablePath(name) || !size || size > 2 * MiB) {
      skipped++;
      continue;
    }
    let text;
    try { text = cleanMaterialText(utf8.decode(data)); }
    catch { skipped++; continue; }
    if (text.startsWith('version https://git-lfs.github.com/spec/v1\n')) { skipped++; continue; }
    if (seen.has(name)) throw invalidArchive();
    total += size;
    if (total > 32 * MiB || entries.length >= 10000) throw tooLarge('仓库可读文本超过 32 MiB 或 10000 个文件');
    seen.add(name);
    entries.push({name, text});
  }
  if (!entries.length) throw Object.assign(new Error('该提交没有可索引的 UTF-8 项目文本。'), {status: 422});
  return { entries, skipped };
}
