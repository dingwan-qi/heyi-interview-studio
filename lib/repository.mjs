import { cleanMaterialText, isAllowedMaterialName } from './materials.mjs';

const sha = /^[0-9a-f]{40}$/;
const maxFileBytes = 160 * 1024;
const maxFiles = 8;
const maxTotalChars = 24000;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

function repositoryName(input) {
  const address = typeof input === 'string' ? input.trim() : '';
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,104})\/?$/i.exec(address);
  const name = match?.[2].replace(/\.git$/i, '');
  if (!name || name === '.' || name === '..' || name.length > 100) {
    throw failure(400, '请输入公开 GitHub 仓库的首页地址，例如 https://github.com/owner/repo。');
  }
  return match[1] + '/' + name;
}

async function getBytes(url, fetchImpl, signal, limit, accept) {
  const response = await fetchImpl(url, { signal, redirect: 'error',
    headers: { Accept: accept, 'User-Agent': 'heyi-interview-studio' } });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) throw failure(404, '未找到公开仓库或文件，请核对仓库地址。');
    if (response.status === 409) throw failure(400, '仓库还没有可读取的提交。');
    if (response.status === 429 || response.status === 403) {
      throw failure(429, 'GitHub 暂时限制了匿名读取，请稍后再试，或直接上传相关文件。');
    }
    throw failure(502, 'GitHub 读取失败（HTTP ' + response.status + '），请稍后重试。');
  }
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw failure(413, 'GitHub 返回的内容超过读取上限。');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw failure(413, 'GitHub 返回的内容超过读取上限。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

// Interleave documentation, build manifests and code so monorepo manifests
// or translated READMEs cannot fill the entire discussion packet.
function candidateFiles(entries) {
  const groups = [[], [], [], []];
  for (const item of entries) {
    const name = item.path;
    if (item.type !== 'blob' || !['100644', '100755'].includes(item.mode) || !sha.test(item.sha) ||
        !(item.size > 0 && item.size <= maxFileBytes) || typeof name !== 'string' ||
        !isAllowedMaterialName(name)) continue;
    if (/(?:^|\/)(?:\.[^/]+|node_modules|vendor|dist|build|target|coverage|generated|__pycache__|__tests__)(?:\/|$)/i.test(name) ||
        /(?:^|\/)(?:package-lock\.json|yarn\.lock|go\.sum|.*\.lock|pnpm-lock\.yaml)$|\.(?:min\.(?:css|js)|map|generated\.\w+)$/i.test(name)) continue;
    const filename = name.split('/').at(-1);
    let group = 3;
    if (/^readme(?:\.|$)/i.test(filename)) group = 0;
    else if (/^(?:package\.json|deno\.jsonc?|requirements[^/]*\.txt|pyproject\.toml|go\.(?:mod|work)|cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|gemfile|dockerfile(?:\..+)?|(?:docker-)?compose\.ya?ml|.*\.csproj|makefile|cmakelists\.txt)$/i.test(filename)) group = 1;
    else if (/\.(?:md|mdx|markdown|rst|txt)$/i.test(filename) && !/^(?:license|licence|changelog|contributing|code.of.conduct|authors|copyright)\b/i.test(filename)) group = 2;
    else if (!/\.(?:[cm]?[jt]sx?|pyi?|go|rs|java|kt|swift|dart|cs|c|cc|cpp|h|hpp|rb|php|vue|svelte|astro|scala|exs?|sh|sql|graphql|gql|proto|lua|tf|html?|css|scss|sass|ps1)$/i.test(filename)) continue;
    groups[group].push(item);
  }
  function priority(item) {
    const path = item.path;
    return path.split('/').length * 4 + (/\b(?:example|examples|test|tests|fixtures)\b/i.test(path) ? 12 : 0) -
      (/(?:^|\/)(?:package\.json|readme\.md|(?:architecture|design|overview|架构|设计|main|app|server|index)\.[^.]+)$/i.test(path) ? 3 : 0);
  }
  groups.forEach(group => group.sort((a, b) => priority(a) - priority(b) || a.path.localeCompare(b.path)));
  const order = [0, 1, 3, 2, 1, 3, 3, 0];
  const result = [];
  while (result.length < 16 && groups.some(group => group.length)) {
    for (const group of order) if (groups[group].length && result.length < 16) result.push(groups[group].shift());
  }
  return result;
}

const commonPaths = [
  'README.md', 'package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml',
  'requirements.txt', 'Dockerfile', 'server.mjs', 'src/main.ts', 'src/index.ts', 'src/main.rs',
  'main.go', 'app.py', 'compose.yaml', 'docs/architecture.md',
];

async function sourcePlan(repository, fetchImpl, signal) {
  const base = 'https://api.github.com/repos/' + repository;
  const json = async (path, limit) => JSON.parse((await getBytes(base + path, fetchImpl, signal, limit, 'application/vnd.github+json')).toString('utf8'));
  let revision;
  try {
    const [head] = await json('/commits?per_page=1', 256 * 1024);
    revision = head?.sha;
    const tree = head?.commit?.tree?.sha;
    if (!sha.test(revision) || !sha.test(tree)) throw failure(422, '仓库没有可用的提交或文件目录。');
    let index, rootOnly = false;
    try { index = await json('/git/trees/' + tree + '?recursive=1', 4 * 1024 * 1024); }
    catch (error) {
      if (error.status !== 413) throw error;
      rootOnly = true;
      index = await json('/git/trees/' + tree, 512 * 1024);
    }
    if (!Array.isArray(index?.tree)) throw failure(502, 'GitHub 没有返回有效的文件目录。');
    const note = rootOnly ? '目录较大，本次只查看了仓库根目录。' : index.truncated ? 'GitHub 返回了部分目录。' : '';
    return { revision, paths: candidateFiles(index.tree).map(item => item.path), note };
  } catch (error) {
    if (error.status !== 429) throw error;
    // The public ref advertisement gives us an immutable HEAD even if the
    // unauthenticated REST quota is exhausted. Never negotiate or clone a pack.
    if (!sha.test(revision)) {
      const address = 'https://github.com/' + repository + '.git/info/refs?service=git-upload-pack';
      const refs = await getBytes(address, fetchImpl, signal, 1024 * 1024, 'application/x-git-upload-pack-advertisement');
      revision = /(?:^|\n)[\da-f]{4}([\da-f]{40}) HEAD(?:\x00|\n)/.exec(refs.toString('utf8'))?.[1] ??
        /0000[\da-f]{4}([\da-f]{40}) HEAD\x00/.exec(refs.toString('utf8'))?.[1];
      if (!sha.test(revision)) throw failure(429, 'GitHub 目录暂时受限，当前无法确认默认分支，请稍后重试或上传文件。');
    }
    return { revision, paths: commonPaths, probing: true, note: 'GitHub 目录暂时受限，本次仅探查常见的项目文件路径。' };
  }
}

export async function importRepository(url, { fetchImpl = fetch } = {}) {
  const repository = repositoryName(url);
  const signal = AbortSignal.timeout(20000);
  try {
    const { revision, paths, note, probing } = await sourcePlan(repository, fetchImpl, signal);
    const files = [];
    let remaining = maxTotalChars;
    let limitedByService = false;
    let skipped = 0;
    for (let i = 0; i < paths.length && remaining > 0 && files.length < maxFiles;) {
      const batch = paths.slice(i, i + Math.min(2, maxFiles - files.length));
      i += batch.length;
      const results = await Promise.allSettled(batch.map(async path => {
        const rawUrl = 'https://raw.githubusercontent.com/' + repository + '/' + revision + '/' + path.split('/').map(encodeURIComponent).join('/');
        const raw = await getBytes(rawUrl, fetchImpl, signal, maxFileBytes, 'application/octet-stream');
        return cleanMaterialText(utf8.decode(raw));
      }));
      for (const [j, result] of results.entries()) {
        if (result.status === 'rejected' || !result.value) {
          if (!probing || result.reason?.status !== 404) skipped++;
          if (result.reason?.status === 429) limitedByService = true;
          continue;
        }
        if (!remaining) break;
        const original = result.value;
        const text = original.slice(0, Math.min(6000, remaining)).replace(/[\uD800-\uDBFF]$/, '');
        if (!text) continue;
        files.push({ name: batch[j], text, kind: 'repository', repository, revision, truncated: text.length < original.length });
        remaining -= text.length;
      }
      if (limitedByService || signal.aborted) break;
    }
    if (!files.length) {
      if (signal.aborted) throw signal.reason;
      if (limitedByService) throw failure(429, 'GitHub 暂时限制了匿名读取，请稍后重试，或直接上传文件。');
      throw failure(422, '没有读到可用的项目文本。可以直接上传 README、依赖清单或源码。');
    }
    const parts = ['从提交 ' + revision.slice(0, 7) + ' 选读了 ' + files.length + ' 个文件，只使用列表中的内容。'];
    if (note) parts.push(note);
    if (skipped) parts.push('跳过了 ' + skipped + ' 个无法使用的候选文件。');
    if (limitedByService || signal.aborted) parts.push('其余内容因读取限制未导入。');
    if (files.some(file => file.truncated)) parts.push('较长文件仅保留开头节选。');
    return { repository, revision, files, notice: parts.join('') };
  } catch (error) {
    if (signal.aborted) throw failure(504, 'GitHub 读取超时，请稍后重试，或上传相关文件。');
    if (error.status) throw error;
    throw failure(502, '无法读取 GitHub 的仓库数据，请检查网络，或直接上传项目文件。');
  }
}
