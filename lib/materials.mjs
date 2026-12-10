import { posix } from 'node:path';

const perFile = 6000;
const perRoom = 32000;
const maxFiles = 12;
const knownNames = /^(readme(?:\.[\w-]+)?|dockerfile(?:\.[\w-]+)?|makefile|gemfile|procfile|cmakelists\.txt|go\.mod|go\.work|gradlew)$/i;
const textExtension = /\.(?:md|mdx|markdown|rst|txt|jsonc?|toml|ini|ya?ml|xml|properties|conf|gradle|kts?|java|scala|groovy|cs|csproj|fs|fsproj|vb|sln|go|rs|pyi?|ipynb|rb|php|swift|dart|c|cc|cpp|cxx|h|hpp|m|mm|sql|graphql|gql|proto|html?|css|s[ac]ss|less|vue|svelte|astro|[cm]?[jt]sx?|sh|bash|zsh|ps1|r|exs?|erl|lua|pl|clj|hs|tf|cmake|lock\.example)$/i;
const excludedDir = /^(?:node_modules|vendor|dist|build|coverage|target|__pycache__|venv)$/i;
const sensitiveName = /(?:^|[._-])(?:credentials?|secrets?|keystore|id_rsa|id_ed25519|private[._-]?key|service[._-]?account|kubeconfig)(?:[._-]|$)/i;
const generated = /(?:\.min\.[cm]?[jt]s|\.min\.css|(?:package-lock|npm-shrinkwrap)\.json|pnpm-lock\.ya?ml|\.lock)$/i;

export class MaterialError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function isAllowedMaterialName(name) {
  if (typeof name !== 'string' || !name.trim() || name !== name.trim() || name.length > 240 ||
      /[\\:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name)) return false;
  const parts = name.split('/');
  if (parts.some(p => !p || p.startsWith('.') || excludedDir.test(p) || sensitiveName.test(p))) return false;
  const leaf = posix.basename(name);
  return !generated.test(leaf) && (knownNames.test(leaf) || textExtension.test(leaf));
}

export function cleanMaterialText(value) {
  if (typeof value !== 'string' || !value.trim()) throw new MaterialError('资料没有可读取的文字。');
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f\ufffd]/.test(value) || !value.isWellFormed()) {
    throw new MaterialError('资料必须是 UTF-8 纯文本。');
  }
  const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
  const apiToken = /(?:\bsk-(?:proj-|ant-)?[a-zA-Z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{25,}|\bAKIA[A-Z0-9]{16}\b|\bxai-[a-zA-Z0-9_-]{24,})/;
  if (privateKey.test(value) || apiToken.test(value)) throw new MaterialError('资料中疑似含有密钥，请移除后再导入。');
  return value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

export function prepareUploads(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > maxFiles) {
    throw new MaterialError('请选择 1 至 12 份文本资料。');
  }
  let bytes = 0;
  const entries = files.map(file => {
    if (!isAllowedMaterialName(file?.name) || file.name.includes('/')) {
      throw new MaterialError('不支持该文件名或格式。请上传 Markdown、文本、源码或依赖清单。');
    }
    if (typeof file.text !== 'string') throw new MaterialError('文件内容格式无效。');
    const fileSize = Buffer.byteLength(file.text);
    bytes += fileSize;
    if (fileSize > 256 * 1024 || bytes > 512 * 1024) throw new MaterialError('每个文件最多 256 KiB，单次上传合计最多 512 KiB。', 413);
    const text = cleanMaterialText(file.text);
    const excerpt = text.slice(0, perFile).replace(/[\uD800-\uDBFF]$/, '');
    return { name: file.name, text: excerpt, kind: 'upload', truncated: excerpt.length < text.length };
  });
  const materials = validateMaterials(entries);
  return { files: materials, notice: materials.some(f => f.truncated) ? '部分文件较长，仅导入了预览中显示的片段。' : '' };
}

// Recheck at room creation: clients can send the session request without the preview step.
export function validateMaterials(entries = []) {
  if (!Array.isArray(entries) || entries.length > maxFiles) throw new MaterialError('一场讨论最多可使用 12 份资料。');
  const seen = new Set();
  let length = 0;
  return entries.map(entry => {
    if (!isAllowedMaterialName(entry?.name) || !['upload', 'repository'].includes(entry.kind)) {
      throw new MaterialError('资料来源或文件名无效。');
    }
    const { name, kind } = entry;
    const text = cleanMaterialText(entry.text);
    length += text.length;
    if (text.length > perFile || length > perRoom) throw new MaterialError('每份摘录最多 6000 字符，每场合计最多 32000 字符。');
    const file = { name, kind, text, truncated: entry.truncated === true };
    if (kind === 'repository') {
      if (typeof entry.repository !== 'string' || !/^[\w-]{1,39}\/[\w.-]{1,100}$/.test(entry.repository) ||
          /^\.{1,2}$/.test(entry.repository.split('/')[1]) ||
          typeof entry.revision !== 'string' || !/^[a-f\d]{40}$/i.test(entry.revision)) {
        throw new MaterialError('仓库资料缺少有效的仓库名或提交版本。');
      }
      file.repository = entry.repository;
      file.revision = entry.revision;
    } else if (name.includes('/')) {
      throw new MaterialError('上传资料只能使用文件名。');
    }
    const id = JSON.stringify([kind, file.repository ?? '', name]);
    if (seen.has(id)) throw new MaterialError('同一份资料只能添加一次。');
    seen.add(id);
    return file;
  });
}
