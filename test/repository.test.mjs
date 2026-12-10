import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { importRepository } from '../lib/repository.mjs';

const commit = 'a'.repeat(40);
const url = 'https://github.com/team/demo';

function tarEntry(name, value, type = '0') {
  const text = Buffer.from(value);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644', 100);
  header.write(text.length.toString(8).padStart(11, '0'), 124);
  header.fill(32, 148, 156);
  header.write(type, 156);
  header.write('ustar', 257);
  const sum = header.reduce((n, byte) => n + byte, 0);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return [header, text, Buffer.alloc((512 - text.length % 512) % 512)];
}

function pax(key, value) {
  const rest = ' ' + key + '=' + value + '\n';
  let length = Buffer.byteLength(rest) + 1;
  while (length !== String(length).length + Buffer.byteLength(rest)) length = String(length).length + Buffer.byteLength(rest);
  return String(length) + rest;
}

function fixture(files, { limited = false, archive } = {}) {
  const calls = [];
  const root = 'demo-' + commit + '/';
  const compressed = archive ?? gzipSync(Buffer.concat([
    ...tarEntry('pax_global_header', pax('comment', commit), 'g'),
    ...tarEntry(root, '', '5'),
    ...files.flatMap(([name, value, type]) => {
      const path = root + name;
      if (Buffer.byteLength(path) <= 100) return tarEntry(path, value, type);
      return [...tarEntry('pax_header', pax('path', path), 'x'), ...tarEntry(root + 'short', value, type)];
    }),
    Buffer.alloc(1024),
  ]));
  const fetchImpl = async (address, options) => {
    calls.push(address);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    assert.ok(!Object.keys(options.headers).some(key => key.toLowerCase() === 'authorization'));
    if (address === 'https://api.github.com/repos/team/demo/commits?per_page=1') {
      return limited ? new Response(null, {status: 429}) : Response.json([{sha: commit}]);
    }
    if (address === url + '.git/info/refs?service=git-upload-pack') {
      return new Response('001e# service=git-upload-pack\n00000102' + commit + ' HEAD\x00symref=HEAD:refs/heads/main\n0000');
    }
    assert.equal(address, 'https://codeload.github.com/team/demo/tar.gz/' + commit);
    return new Response(compressed);
  };
  return {fetchImpl, calls};
}

test('固定一次提交，跨目录索引所有可读文本、测试、CI、未知后缀与完整长文件', async () => {
  const deep = 'packages/模型/' + '组件子目录/'.repeat(12) + 'scheduler.impl';
  const long = 'x'.repeat(64000) + '\nTAIL_SENTINEL';
  const files = [
    ['README.md','架构说明'], ['.github/workflows/build.yml','jobs: {}'], ['LICENSE','MIT License'],
    ['.gitignore','node_modules/'], [deep,long], ...Array.from({length: 15}, (_, i) => ['tests/adapter' + i + '.ts','export {}']),
  ];
  const {fetchImpl, calls} = fixture(files);
  const result = await importRepository('git@github.com:team/demo.git', {fetchImpl});
  assert.equal(result.revision, commit);
  assert.equal(result.repository, 'team/demo');
  assert.equal(result.skipped, 0);
  assert.deepEqual(result.entries, files.map(([name,text]) => ({name,text})));
  assert.match(result.notice, /20 个文本/);
  assert.equal(calls.length, 2);
});

test('按内容和路径跳过二进制、凭据、生成目录、超大文件及链接', async () => {
  const files = [
    ['src/feature.newformat','源码'], ['.env','X=hidden'], ['.aws/config','[profile main]'],
    ['sub/credentials.json','{}'], ['application.yml','key: sk-'+'a'.repeat(28)],
    ['src/binary',Buffer.from([0,1,0xff])], ['node_modules/example/index.js','generated'],
    ['sub/link','../private','2'], ['sub/link2','../etc','1'], ['big.sql','z'.repeat(2*1024*1024+1)],
    ['../../outside','escape'], ['module/lfs','version https://git-lfs.github.com/spec/v1\noid sha256:0123'],
    ['out.pdf','%PDF-1.0\n'],
  ];
  const result = await importRepository(url, fixture(files));
  assert.deepEqual(result.entries, [{name:'src/feature.newformat',text:'源码'}]);
  assert.equal(result.skipped, files.length-1);
});

test('匿名 API 限流时从公开 HEAD 确认提交，依旧读取整个快照', async () => {
  const options = fixture([['sub/nested.feature','feature']], {limited:true});
  const result = await importRepository(url, options);
  assert.equal(result.entries[0].name, 'sub/nested.feature');
  assert.equal(options.calls.length, 3);
  assert.match(options.calls.at(-1), new RegExp(commit + '$'));
});

test('给定原场次的完整提交号时只读取该不可变快照', async () => {
  const options = fixture([['sub/old.feature','old']]);
  const result = await importRepository(url, {...options, revision:commit.toUpperCase()});
  assert.equal(result.revision, commit);
  assert.match(options.calls[0], /^https:\/\/codeload\.github\.com\//);
  assert.equal(options.calls.length, 1);
});

test('无效 GitHub 仓库地址或提交号在获取数据前被拒绝', async () => {
  const fetchImpl = () => assert.fail('非法输入不应触发远程读取');
  for (const input of ['https://evil.test/org/repo','https://github.com:443/org/repo','http://github.com/org/repo',
    'https://u@github.com/org/repo','https://github.com/org/repo/tree/main','https://github.com/org/..',
    'git@internal:org/repo.git','https://github.com/org/repo?x=1','file:///tmp/repo']) {
    await assert.rejects(importRepository(input, {fetchImpl}), e => e.status === 400);
  }
  for (const revision of ['HEAD','main','../..',commit.slice(0,7),'',null]) {
    await assert.rejects(importRepository(url, {fetchImpl,revision}), e => e.status === 400);
  }
});

test('超过全仓总预算、损坏的归档或没有可用正文时没有部分成功结果', async () => {
  const full = 'x'.repeat(2*1024*1024);
  const files = Array.from({length:17}, (_,i) => ['src/text'+i,full]);
  await assert.rejects(importRepository(url,fixture(files)), e => e.status === 413 && /32 MiB/.test(e.message));
  await assert.rejects(importRepository(url,fixture([],{archive:gzipSync(Buffer.alloc(512))})), e => e.status === 502);
  await assert.rejects(importRepository(url,fixture([['.env','ignored']])), e => e.status === 422);
});

test('远端大小上限、限流和私有仓库显示原因', async () => {
  const fetchImpl = async () => new Response(null,{headers:{'Content-Length':String(32*1024*1024+1)}});
  await assert.rejects(importRepository(url, {fetchImpl,revision:commit}), e => e.status === 413);
  for (const [status, expected] of [[429,/限制/],[404,/公开仓库/]]) {
    await assert.rejects(importRepository(url, {fetchImpl: async () => new Response(null,{status})}), expected);
  }
});
