import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MaterialError } from './materials.mjs';

const folder = resolve(process.env.DATA_DIR || fileURLToPath(new URL('../.data/', import.meta.url)), 'repositories');
const recent = new Map();

// The archive stays on disk. A room stores only a reference to its immutable revision.
function remember(corpus) {
  recent.delete(corpus.id);
  recent.set(corpus.id, corpus);
  if (recent.size > 2) recent.delete(recent.keys().next().value);
  return corpus;
}

function metadata({ id, repository, revision, entries, skipped }) {
  return { id, repository, revision, count: entries.length, skipped };
}

export function saveRepositoryCorpus({ repository, revision, entries, skipped }) {
  const id = createHash('sha256').update(repository.toLowerCase() + '@' + revision).digest('hex');
  const file = join(folder, id + '.json');
  if (existsSync(file)) return metadata(getRepositoryCorpus(id));
  mkdirSync(folder, { recursive: true });
  const corpus = { id, repository, revision, entries, skipped };
  const temp = join(folder, randomUUID() + '.tmp');
  try {
    writeFileSync(temp, JSON.stringify(corpus), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  return metadata(remember(corpus));
}

export function getRepositoryCorpus(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new MaterialError('仓库标识无效。');
  if (recent.has(id)) return remember(recent.get(id));
  try {
    return remember(JSON.parse(readFileSync(join(folder, id + '.json'), 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') throw new MaterialError('这份仓库快照已不可用，请重新导入。', 404);
    throw error;
  }
}

export function roomRepositories(ids = []) {
  if (!Array.isArray(ids) || ids.length > 4 || new Set(ids).size !== ids.length) {
    throw new MaterialError('每场最多可添加四个不同的仓库。');
  }
  const catalogs = ids.map(id => metadata(getRepositoryCorpus(id)));
  if (new Set(catalogs.map(c => c.repository.toLowerCase())).size !== catalogs.length) {
    throw new MaterialError('同一场讨论中每个仓库只能选用一个提交版本。');
  }
  return catalogs;
}

export function getRepositoryFile(id, name) {
  if (typeof name !== 'string' || !name.length) throw new MaterialError('请选择仓库目录中的文件。');
  const file = getRepositoryCorpus(id).entries.find(entry => entry.name === name);
  if (!file) throw new MaterialError('这个文件没有收录在所选提交的可读目录中。', 404);
  return file;
}
