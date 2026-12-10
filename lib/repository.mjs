import { readRepositoryArchive } from './repository-archive.mjs';

const sha = /^[a-f0-9]{40}$/i;
const maxArchiveBytes = 32 * 1024 * 1024;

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
    if (response.status === 404) throw failure(404, '未找到公开仓库或该提交，请核对仓库地址。');
    if (response.status === 409) throw failure(400, '仓库还没有可读取的提交。');
    if (response.status === 429 || response.status === 403) {
      throw failure(429, 'GitHub 暂时限制了匿名读取，请稍后再试。');
    }
    throw failure(502, 'GitHub 读取失败（HTTP ' + response.status + '），请稍后重试。');
  }
  const tooLarge = () => failure(413, 'GitHub 返回的数据超过 ' + (limit / 1024 / 1024) + ' MiB，本次未导入。');
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

async function currentRevision(repository, fetchImpl, signal) {
  let revision;
  try {
    const url = 'https://api.github.com/repos/' + repository + '/commits?per_page=1';
    const raw = await getBytes(url, fetchImpl, signal, 256 * 1024, 'application/vnd.github+json');
    revision = JSON.parse(raw.toString('utf8'))?.[0]?.sha;
  } catch (error) {
    if (error.status !== 429) throw error;
    const url = 'https://github.com/' + repository + '.git/info/refs?service=git-upload-pack';
    const refs = await getBytes(url, fetchImpl, signal, 1024 * 1024, 'application/x-git-upload-pack-advertisement');
    revision = /(?:^|\n|0000)[\da-f]{4}([\da-f]{40}) HEAD(?:\x00|\n)/.exec(refs.toString('utf8'))?.[1];
  }
  if (!sha.test(revision)) throw failure(422, '无法确定仓库默认分支的提交版本。');
  return revision.toLowerCase();
}

export async function importRepository(url, { revision, fetchImpl = fetch } = {}) {
  const repository = repositoryName(url);
  if (revision !== undefined && (typeof revision !== 'string' || !sha.test(revision))) {
    throw failure(400, '仓库提交版本必须是完整的 40 位提交编号。');
  }
  const signal = AbortSignal.timeout(60000);
  try {
    const commit = revision?.toLowerCase() ?? await currentRevision(repository, fetchImpl, signal);
    const address = 'https://codeload.github.com/' + repository + '/tar.gz/' + commit;
    const archive = await getBytes(address, fetchImpl, signal, maxArchiveBytes, 'application/x-gzip');
    const { entries, skipped } = await readRepositoryArchive(archive, commit);
    signal.throwIfAborted();
    const notice = '已索引提交 ' + commit.slice(0, 7) + ' 中的 ' + entries.length + ' 个文本文件。' +
      (skipped ? '跳过 ' + skipped + ' 个二进制、敏感、生成、超出 2 MiB 或其他不可读文件。' : '');
    return { repository, revision: commit, entries, skipped, notice };
  } catch (error) {
    if (signal.aborted) throw failure(504, 'GitHub 读取超时，请稍后重试，或上传相关文件。');
    if (error.status) throw error;
    throw failure(502, '无法读取 GitHub 的仓库快照，请检查网络，或上传相关文件。');
  }
}
