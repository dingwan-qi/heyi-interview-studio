import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const entry = fileURLToPath(new URL('../server.mjs', import.meta.url));

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'group-room-test-'));
  let child;
  let base;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      child.kill();
      await stopped;
    }
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  async function start(extraEnv = {}) {
    child = spawn(process.execPath, [entry], {
      cwd: dir,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, TMPDIR: dir,
        HEYI_ENV_FILE: join(dir, '.env'), PORT: '0', DATA_DIR: dir, ...extraEnv,
      },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = await new Promise((resolve, reject) => {
      let buffer = '';
      child.on('error', reject);
      child.once('exit', code => reject(new Error(`Backend exited before listen: ${code}`)));
      child.stdout.on('data', chunk => {
        buffer += chunk.toString();
        const match = /http:\/\/127\.0\.0\.1:\d+/.exec(buffer);
        if (match) resolve(match[0]);
      });
    });
    base = output;
  }
  async function call(path, body) {
    const options = body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    };
    const res = await fetch(base + path, { ...options, signal: AbortSignal.timeout(7000) });
    const value = await res.json();
    assert.ok(res.ok, `HTTP ${res.status}: ${JSON.stringify(value)}`);
    return value;
  }
  async function create() {
    const { topics } = await call('/api/config');
    const room = await call('/api/sessions', { topicId: topics[0].id, durationMinutes: 10 });
    return { room, path: `/api/sessions/${room.id}` };
  }
  return { start, stop, call, create, dir, url: () => base };
}

test('整仓目录与源文件按提交保存，旧场次可以原地补全，已结束的记录保持原样', async t => {
  const app = await fixture(t);
  const repository = 'example/coverage';
  const revision = 'a'.repeat(40);
  const name = 'nested/worker.mjs';
  const text = 'export const batchSize = 24;';
  const input = { repository, revision, entries: [{ name: 'README.md', text: '项目说明' }, { name, text }], skipped: 1 };
  const store = new URL('../lib/repository-store.mjs', import.meta.url).href;
  const seed = `import {saveRepositoryCorpus} from ${JSON.stringify(store)};
    import {readFileSync} from 'node:fs';
    console.log(JSON.stringify(saveRepositoryCorpus(JSON.parse(readFileSync(0,'utf8')))))`;
  const catalog = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', seed], {
    env: { ...process.env, DATA_DIR: app.dir }, input: JSON.stringify(input), encoding: 'utf8', windowsHide: true,
  }));
  assert.equal(catalog.count, 2);
  await app.start();
  const params = { topicId: 'custom', customTopic: '请解释 nested/worker.mjs 的 batchSize。', durationMinutes: 10 };
  const room = await app.call('/api/sessions', { ...params, repositories: [catalog.id] });
  const path = '/api/sessions/' + room.id;
  assert.deepEqual(room.repositories, [catalog]);
  assert.deepEqual(room.repositoryReads, []);
  assert.deepEqual((await app.call('/api/materials/catalog', { id: catalog.id })).paths, ['README.md', name]);
  assert.deepEqual(await app.call('/api/materials/source', { id: catalog.id, name }), { name, text });
  await assert.rejects(app.call('/api/materials/source', { id: catalog.id, name: '../.env' }), /HTTP 404/);
  await assert.rejects(app.call('/api/sessions', { ...params, repositories: ['missing'] }), /HTTP 400/);
  const spoken = await app.call(path + '/next', { revision: room.revision });
  assert.ok(spoken.repositoryReads.some(file => file.name === name && file.revision === revision));
  await app.stop();
  await app.start();
  assert.deepEqual((await app.call(path)).repositoryReads, spoken.repositoryReads);
  assert.equal((await app.call('/api/materials/source', { id: catalog.id, name })).text, text);
  const excerpt = { name: 'README.md', text: '项目说明', kind: 'repository', repository, revision };
  const old = await app.call('/api/sessions', { ...params, materials: [excerpt] });
  const oldPath = '/api/sessions/' + old.id;
  const upgraded = await app.call(oldPath + '/repository', { id: catalog.id });
  assert.deepEqual(upgraded.repositories, [catalog]);
  assert.equal(upgraded.materials[0].text, excerpt.text);
  assert.deepEqual(await app.call(oldPath + '/repository', { id: catalog.id }), upgraded);
  const other = await app.call('/api/sessions', params);
  const otherPath = '/api/sessions/' + other.id;
  await assert.rejects(app.call(otherPath + '/repository', { id: catalog.id }), /HTTP 400/);
  const finished = await app.call(otherPath + '/finish', {});
  assert.deepEqual(await app.call(otherPath + '/repository', { id: catalog.id }), finished);
});

test('上传摘录按预览保存到房间，重启和复盘后仍可查看，后续房间互不共享', { timeout: 15000 }, async t => {
  const app = await fixture(t);
  await app.start();
  const text = '# 架构\r\n通过 SQLite 存储练习。\n' + '其他说明。'.repeat(1800);
  const preview = await app.call('/api/materials/files', { files: [{ name: '架构.md', text }] });
  assert.equal(preview.files[0].truncated, true);
  assert.equal(preview.files[0].text.length, 6000);
  assert.ok(preview.files[0].text.includes('\n通过 SQLite'));
  const params = { topicId: 'custom', customTopic: '这里选 SQLite 合适吗？', durationMinutes: 10 };
  const room = await app.call('/api/sessions', { ...params, materials: preview.files });
  await app.stop();
  await app.start();
  const path = '/api/sessions/' + room.id;
  assert.deepEqual((await app.call(path)).materials, preview.files);
  assert.deepEqual((await app.call(path + '/finish', {})).materials, preview.files);
  assert.deepEqual((await app.call('/api/sessions', params)).materials, []);
});

test('在上传和创建房间两处检查资料，拦截密钥、二进制、重复资料和超额文本', async t => {
  const app = await fixture(t);
  await app.start();
  const endpoint = '/api/materials/files';
  await assert.rejects(app.call(endpoint, { files: [{ name: 'notes.md', text: 'x'.repeat(6100) + '-----BEGIN PRIVATE KEY-----' }] }), /HTTP 400/);
  await assert.rejects(app.call(endpoint, { files: [{ name: '源码.py', text: 'x\0y' }] }), /HTTP 400/);
  await assert.rejects(app.call(endpoint, { files: [{ name: 'a.md', text: 'a'.repeat(256 * 1024 + 1) }] }), /HTTP 413/);
  const params = { topicId: 'campus-budget', durationMinutes: 10 };
  const note = { name: 'README.md', text: 'example', kind: 'upload' };
  for (const files of [
    [{ ...note, name: '.env' }], [note, note], [{ ...note, text: 'x'.repeat(6001) }],
    [{ ...note, kind: 'repository', repository: 'example/repo', revision: 'invalid' }],
    Array.from({ length: 6 }, (_, i) => ({ ...note, name: i + '.md', text: 'x'.repeat(6000) })),
  ]) {
    await assert.rejects(app.call('/api/sessions', { ...params, materials: files }), /HTTP 400/);
  }
  assert.ok(!(await readdir(app.dir)).some(name => name.endsWith('.json')));
});

test('准备页刷新密钥状态，三模型开场前检查配置并固定每位队友的模型', { timeout: 15000 }, async t => {
  const app = await fixture(t);
  const envFile = join(app.dir, '.env');
  const setup = 'DEEPSEEK_API_KEY=secret-fixture-ds\nDEEPSEEK_MODEL=fixture-ds\n';
  await writeFile(envFile, setup);
  await app.start();
  const cfg = await app.call('/api/config');
  const input = { topicId: cfg.topics[0].id, durationMinutes: 10 };
  assert.equal(cfg.multiModel.ready, false);
  assert.deepEqual(cfg.multiModel.providers.map(p => [p.speakerId, p.configured]), [
    ['lin', true], ['zhou', false], ['xu', false],
  ]);
  await assert.rejects(app.call('/api/sessions', { ...input, lineup: 'multi' }),
    err => /HTTP 400:/.test(err.message) && /周宁.*OpenAI/.test(err.message) && /许言.*Grok/.test(err.message));
  await assert.rejects(app.call('/api/sessions', { ...input, lineup: 'unknown' }), /HTTP 400:/);
  assert.ok(!(await readdir(app.dir)).some(name => name.endsWith('.json')));
  const shared = await app.call('/api/sessions', input);
  assert.equal(shared.lineup, 'shared');
  assert.equal(shared.mode, 'demo');
  assert.ok(shared.teammates.every(m => !Object.hasOwn(m, 'provider')));

  const full = setup + 'OPENAI_API_KEY=secret-fixture-oa\nOPENAI_MODEL=fixture-oa\nXAI_API_KEY=secret-fixture-xa\nXAI_MODEL=fixture-xa\n';
  await writeFile(envFile, full);
  const { multiModel } = await app.call('/api/config');
  assert.equal(multiModel.ready, true);
  const room = await app.call('/api/sessions', { ...input, lineup: 'multi' });
  assert.equal(room.mode, 'model');
  assert.equal(room.lineup, 'multi');
  assert.deepEqual(room.teammates.map(m => [m.id, m.provider, m.model, m.modelLabel]), [
    ['lin', 'deepseek', 'fixture-ds', multiModel.providers[0].label],
    ['zhou', 'openai', 'fixture-oa', multiModel.providers[1].label],
    ['xu', 'xai', 'fixture-xa', multiModel.providers[2].label],
  ]);
  const disk = await readFile(join(app.dir, room.id + '.json'), 'utf8');
  assert.doesNotMatch(disk + JSON.stringify([room, multiModel, cfg.multiModel]), /secret-fixture-/);
  await writeFile(envFile, full.replace('OPENAI_MODEL=fixture-oa', 'OPENAI_MODEL=future-openai-model'));
  const updated = await app.call('/api/config');
  assert.equal(updated.multiModel.providers[1].model, 'future-openai-model');
  assert.deepEqual(await app.call('/api/sessions/' + room.id), room);
});

test('自拟题目和成员性格随会话保存，不会改变下一场的默认设置', { timeout: 15000 }, async t => {
  const app = await fixture(t);
  await app.start();
  const title = '校刊纸质版还值得保留吗？';
  const prompt = title + '\n请讨论学生阅读习惯、经费取舍和无障碍访问。';
  const room = await app.call('/api/sessions', {
    topicId: 'custom', durationMinutes: 15, customTopic: prompt,
    personalities: { zhou: ' 温和，先倾听每个人的想法。 ' },
  });
  assert.equal(room.topic.title, title);
  assert.equal(room.topic.prompt, prompt);
  assert.deepEqual(room.teammates.map(person => person.personality), ['', '温和，先倾听每个人的想法。', '']);
  await app.stop();
  await app.start();
  assert.deepEqual(await app.call('/api/sessions/' + room.id), room);
  const { room: standard } = await app.create();
  assert.ok(standard.teammates.every(person => person.personality === ''));
  assert.notEqual(standard.topic.id, 'custom');

  const customTeam = await app.call('/api/sessions', {
    topicId: standard.topic.id, durationMinutes: 15, personalities: { zhou: '安静随和，帮助整理共识' },
  });
  const path = '/api/sessions/' + customTeam.id;
  const discussion = await app.call(path + '/turn', { text: '我们先讨论排序标准。', requestId: 'criteria' });
  const response = await app.call(path + '/next', { revision: discussion.revision });
  assert.equal(response.messages.at(-1).speakerId, 'lin');
});

test('服务端校验题目及各个成员设定，接受长度上限', async t => {
  const app = await fixture(t);
  await app.start();
  const base = { topicId: 'custom', durationMinutes: 10, customTopic: '讨论什么？' };
  for (const invalid of [
    { customTopic: '   ' }, { customTopic: 42 }, { customTopic: '题'.repeat(2001) },
    { personalities: null }, { personalities: [] }, { personalities: { wrong: '热情' } },
    { personalities: { lin: 42 } }, { personalities: { xu: '字'.repeat(201) } },
  ]) {
    await assert.rejects(app.call('/api/sessions', { ...base, ...invalid }), /HTTP 400:/);
  }
  const prompt = '题'.repeat(2000);
  const room = await app.call('/api/sessions', { ...base, customTopic: prompt, personalities: { lin: '字'.repeat(200) } });
  assert.equal(room.topic.prompt, prompt);
  assert.ok(room.topic.title.length < prompt.length);
  assert.equal(room.teammates[0].personality.length, 200);
});

test('同时重试只记录一次发言，重启后保留幂等记录及队友回合上限', { timeout: 15000 }, async t => {
  const app = await fixture(t);
  await app.start();
  const { path } = await app.create();
  const turn = { requestId: 'retry-1', text: '周宁，你认为覆盖人数应该排在第一位吗？' };
  const [first, retry] = await Promise.all([app.call(`${path}/turn`, turn), app.call(`${path}/turn`, turn)]);
  assert.equal(first.revision, retry.revision);
  assert.equal(retry.messages.length, 1);
  await app.stop();
  await app.start();
  assert.deepEqual(await app.call(`${path}/turn`, turn), retry);
  const one = await app.call(`${path}/next`, { revision: retry.revision });
  assert.equal(one.messages.at(-1).speakerId, 'zhou');
  assert.deepEqual(await app.call(`${path}/next`, { revision: retry.revision }), one);
  const two = await app.call(`${path}/next`, { revision: one.revision });
  assert.notEqual(two.messages.at(-1).speakerId, 'zhou');
  assert.deepEqual(await app.call(`${path}/next`, { revision: two.revision }), two);
  const finished = await app.call(`${path}/finish`, {});
  assert.equal(finished.status, 'finished');
  assert.ok(finished.review.items.every(item => item.evidenceIds.includes(first.messages[0].id)));
});

test('调度依据讨论意图和点名选人，也给较久未发言的队友留出回合', { timeout: 15000 }, async t => {
  const app = await fixture(t);
  await app.start();
  const { path } = await app.create();
  let turn = 0;
  async function respond(text) {
    const room = await app.call(`${path}/turn`, { text, requestId: `schedule-${++turn}` });
    const next = await app.call(`${path}/next`, { revision: room.revision });
    return next.messages.at(-1).speakerId;
  }
  assert.equal(await respond('建议先按覆盖人数给设施排序。'), 'zhou');
  assert.equal(await respond('我们来归纳现有方案。'), 'xu');
  assert.equal(await respond('周宁，可以先总结我们提出的取舍吗？'), 'zhou');
  assert.equal(await respond('我们再总结一下。'), 'lin');
});

test('服务端截止时间到达后结束讨论并生成可恢复的复盘', { timeout: 15000 }, async t => {
  const app = await fixture(t);
  await app.start();
  const { room, path } = await app.create();
  await app.stop();
  const file = join(app.dir, `${room.id}.json`);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  delete saved.teammates; // Earlier versions did not store a roster.
  delete saved.lineup;
  saved.expiresAt = Date.now() - 1000;
  await writeFile(file, JSON.stringify(saved));
  await app.start();
  const result = await app.call(`${path}/turn`, { text: '这条发言已超时', requestId: 'late' });
  assert.equal(result.lineup, 'shared');
  assert.equal(result.status, 'finished');
  assert.equal(result.messages.length, 0);
  assert.deepEqual(result.teammates.map(person => [person.id, person.personality]), [['lin', ''], ['zhou', ''], ['xu', '']]);
  assert.ok(result.review.summary.length);
  assert.deepEqual(await app.call(path), result);
});

test('模型仍在生成时收到插话，迟到的回复不能写入讨论', { timeout: 15000 }, async t => {
  const app = await fixture(t);
  const incoming = Promise.withResolvers();
  const fakeProvider = createServer((req, res) => {
    req.resume();
    incoming.resolve(res);
  });
  fakeProvider.listen(0, '127.0.0.1');
  await once(fakeProvider, 'listening');
  t.after(() => {
    fakeProvider.closeAllConnections();
    return new Promise(resolve => fakeProvider.close(resolve));
  });
  await app.start({ LLM_BASE_URL: `http://127.0.0.1:${fakeProvider.address().port}/v1`, LLM_API_KEY: 'local-fixture', LLM_MODEL: 'local-fixture' });
  const { room, path } = await app.create();
  const pending = app.call(`${path}/next`, { revision: room.revision });
  const providerResponse = await incoming.promise;
  const interrupted = await app.call(`${path}/interrupt`, {});
  assert.ok(interrupted.revision > room.revision);
  await app.call(`${path}/turn`, { requestId: 'interrupt-1', text: '我想先补充一个排序标准。' });
  providerResponse.end(JSON.stringify({ choices: [{ message: { content: '迟到的回复' } }] }));
  await pending;
  const updated = await app.call(path);
  assert.deepEqual(updated.messages.map(m => m.speakerId), ['user']);
});

test('复盘上游报错后可以只读恢复，明确重试才重新请求模型', { timeout: 15000 }, async t => {
  const app = await fixture(t);
  let attempts = 0;
  let allowReview = false;
  let source;
  const provider = createServer((req, res) => {
    req.resume();
    attempts++;
    if (!allowReview) {
      res.writeHead(429);
      return res.end('private-upstream-message');
    }
    const reply = { summary: '可以核对理由。', items: [{ title: '依据', observation: '说明了理由。', suggestion: '补充权衡条件。', evidence: [{ id: source.id, quote: source.text }] }] };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => {
    provider.closeAllConnections();
    return new Promise(resolve => provider.close(resolve));
  });
  await app.start({ LLM_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`, LLM_API_KEY: 'local-fixture', LLM_MODEL: 'local-fixture' });
  const { path } = await app.create();
  source = (await app.call(`${path}/turn`, { text: '优先考虑安全。', requestId: 'review-retry' })).messages[0];
  await assert.rejects(app.call(`${path}/finish`, {}), error => /429/.test(error.message) && !error.message.includes('private-upstream-message'));
  const saved = await app.call(path);
  assert.equal(saved.status, 'finished');
  assert.equal(saved.review, null);
  assert.deepEqual(saved.messages, [source]);
  assert.equal(attempts, 1);
  allowReview = true;
  const reviewed = await app.call(`${path}/finish`, {});
  assert.deepEqual(reviewed.review.items[0].evidenceIds, [source.id]);
  assert.equal(attempts, 2);
});

test('真实 HTTP 流在生成结束前到达，插话后不提交预览草稿', {timeout:30000}, async t=>{
  const app=await fixture(t);
  let waiting;
  const provider=createServer(async(req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    assert.equal(JSON.parse(body).stream,true);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    waiting=res;
    res.write('data: '+JSON.stringify({choices:[{delta:{content:'第一段'}}]})+'\n\n');
  });
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  t.after(()=>{provider.closeAllConnections();provider.close();});
  await app.start({LLM_BASE_URL:'http://127.0.0.1:'+provider.address().port,LLM_API_KEY:'test',LLM_MODEL:'fixture'});
  const {path}=await app.create();
  async function begin(revision){
    const res=await fetch(app.url()+path+'/next',{method:'POST',headers:{'content-type':'application/json',accept:'text/event-stream'},
      body:JSON.stringify({revision}),signal:AbortSignal.timeout(7000)});
    const reader=res.body.pipeThrough(new TextDecoderStream()).getReader();
    const first=await reader.read();
    assert.match(first.value,/第一段/);
    return reader;
  }
  const first=await begin(0);
  assert.equal((await app.call(path)).messages.length,0);
  const updated=await app.call(path+'/interrupt',{});
  await first.read();
  assert.equal((await app.call(path)).messages.length,0);
  const second=await begin(updated.revision);
  waiting.end('data: '+JSON.stringify({choices:[{delta:{content:'第二段'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  while (!(await second.read()).done) {}
  assert.deepEqual((await app.call(path)).messages.map(m=>m.text),['第一段第二段']);
});
