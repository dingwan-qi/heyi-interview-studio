import assert from 'node:assert/strict';
import test from 'node:test';
import { importRepository } from '../lib/repository.mjs';

const commit = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const url = 'https://github.com/team/demo';

function fixture(files, { oversizedIndex = false } = {}) {
  const calls = [];
  const entries = files.map(([path, value, overrides], i) => ({
    path, type: 'blob', mode: '100644', sha: (i + 1).toString(16).padStart(40, '0'),
    size: Buffer.byteLength(value), ...overrides,
  }));
  const fetchImpl = async (address, options) => {
    const req = new URL(address);
    calls.push(req.pathname + req.search);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    assert.ok(!Object.keys(options.headers).some(key => key.toLowerCase() === 'authorization'));
    if (req.pathname.endsWith('/commits')) {
      assert.equal(req.origin, 'https://api.github.com');
      assert.equal(req.search, '?per_page=1');
      return Response.json([{sha: commit, commit: {tree: {sha: tree}}}]);
    }
    if (req.pathname.includes('/git/trees/')) {
      assert.equal(req.origin, 'https://api.github.com');
      assert.ok(req.pathname.endsWith(tree));
      if (oversizedIndex && req.search) return new Response('too large', { headers: {'Content-Length':'9999999'} });
      return Response.json({ tree: entries });
    }
    assert.equal(req.origin, 'https://raw.githubusercontent.com');
    const i = entries.findIndex(e => decodeURIComponent(req.pathname) === '/team/demo/' + commit + '/' + e.path);
    assert.ok(i >= 0);
    assert.equal(options.headers.Accept, 'application/octet-stream');
    return new Response(files[i][1]);
  };
  return { calls, fetchImpl };
}

test('只向官方匿名端点请求固定提交的 README、清单和源码，排除私密内容', async () => {
  const files = [
    ['README.md', '文档'], ['package.json', '{"dependencies":{"svelte":"5"}}'],
    ['src/app.ts', 'export const app = true;'], ['node_modules/example/index.js','generated'],
    ['.env','unused'], ['credentials.json','unused'], ['yarn.lock','unused'],
    ['secret-link.ts','outside', { mode:'120000' }], ['src/unusable.ts','a\u0000b'],
  ];
  const { fetchImpl, calls } = fixture(files);
  const result = await importRepository('git@github.com:team/demo.git', {fetchImpl});
  assert.equal(result.repository, 'team/demo');
  assert.equal(result.revision, commit);
  assert.deepEqual(result.files.map(f => f.name), ['README.md','package.json','src/app.ts']);
  assert.ok(result.files.every(f => f.repository === result.repository && f.revision === commit && !f.truncated));
  assert.ok(result.files.some(f => f.text.includes('"svelte"')));
  assert.match(result.notice, /跳过/);
  assert.equal(calls.length, 6);
});

test('限定仓库节选总长度和单文件长度，明确提示不完整的内容', async () => {
  const files = Array.from({length: 10}, (_, i) => ['src/file' + i + '.go','界'.repeat(7000)]);
  const r = await importRepository(url + '.git/', fixture(files));
  assert.equal(r.files.length, 4);
  assert.ok(r.files.every(f => f.text.length === 6000 && f.truncated));
  assert.equal(r.files.reduce((n,f) => n+f.text.length, 0), 24000);
  assert.match(r.notice, /节选/);
});

test('大目录回退到根目录，并告知读取范围', async () => {
  const mock = fixture([['README.md','项目概要']], {oversizedIndex:true});
  const r = await importRepository(url, mock);
  assert.match(r.notice, /只查看了仓库根目录/);
  assert.deepEqual(r.files.map(f => f.text), ['项目概要']);
});

test('无效仓库地址在发送请求之前被拒绝', async () => {
  const fetchImpl = () => assert.fail('非法地址不应发起请求');
  for (const input of ['https://evil.test/org/repo','https://github.com:443/org/repo','http://github.com/org/repo',
    'https://u@github.com/org/repo','https://github.com/org/repo/tree/main','https://github.com/org/..',
    'git@internal:org/repo.git','https://github.com/org/repo?x=1','file:///tmp/repo']) {
    await assert.rejects(importRepository(input, {fetchImpl}), e => e.status === 400);
  }
});

test('GitHub 限流与私有仓库返回清楚的导入失败原因', async () => {
  for (const [status, expected] of [[429,/限制/],[404,/公开仓库/]]) {
    await assert.rejects(importRepository(url, {fetchImpl: async () => new Response(null,{status})}), expected);
  }
});

test('匿名目录额度耗尽时，通过 GitHub 公开 HTTPS 引用读取固定版本的常见文件', async () => {
  const fetchImpl = async (address, options) => {
    const req = new URL(address);
    assert.equal(options.redirect, 'error');
    if (req.hostname === 'api.github.com') return new Response(null,{status:429});
    if (req.hostname === 'github.com') {
      assert.equal(req.pathname, '/team/demo.git/info/refs');
      assert.equal(req.search, '?service=git-upload-pack');
      return new Response('001e# service=git-upload-pack\n00000102' + commit + ' HEAD\x00symref=HEAD:refs/heads/main\n0000');
    }
    assert.equal(req.hostname, 'raw.githubusercontent.com');
    assert.ok(req.pathname.startsWith('/team/demo/' + commit + '/'));
    return req.pathname.endsWith('/package.json') ? new Response('{"type":"module"}') : new Response(null,{status:404});
  };
  const r = await importRepository(url, {fetchImpl});
  assert.equal(r.revision, commit);
  assert.deepEqual(r.files.map(f => f.name), ['package.json']);
  assert.match(r.notice, /仅探查常见/);
});
