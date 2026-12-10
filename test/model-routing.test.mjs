import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { before, after } from 'node:test';

const dir = await mkdtemp(join(tmpdir(), 'heyi-routing-'));
const file = join(dir, '.env');
const old = new Map();

before(() => {
  const keys = ['HEYI_ENV_FILE', 'LLM_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL',
    'DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL', 'OPENAI_API_KEY', 'OPENAI_MODEL', 'XAI_API_KEY', 'XAI_MODEL'];
  for (const name of keys) {
    old.set(name, process.env[name]);
    delete process.env[name];
  }
  process.env.HEYI_ENV_FILE = file;
});

after(async () => {
  for (const [name, val] of old) {
    if (val === undefined) delete process.env[name];
    else process.env[name] = val;
  }
  await rm(dir, { recursive: true, force: true });
});

function configure(env) {
  return writeFile(file, Object.entries(env).map(([k, v]) => k + '=' + v).join('\n'));
}

test('三位队友使用自己的服务、凭据与开场模型，共享逐轮记录，复盘由 DeepSeek 生成', async t => {
  const env = { LLM_BASE_URL: 'https://api.deepseek.com/v1', LLM_API_KEY: 'fixture-ds', LLM_MODEL: 'ds-pinned',
    OPENAI_API_KEY: 'fixture-oa', OPENAI_MODEL: 'oa-pinned', XAI_API_KEY: 'fixture-xai', XAI_MODEL: 'xai-pinned' };
  await configure(env);
  const { generateTurn, generateReview, topics, teammates } = await import('../lib/coach.mjs');
  const { getMultiModelConfig } = await import('../lib/providers.mjs');
  const config = getMultiModelConfig();
  assert.equal(config.ready, true);
  assert.doesNotMatch(JSON.stringify(config), /fixture-/);
  const session = { mode: 'model', lineup: 'multi', topic: topics[0], expiresAt: Date.now()+600000,
    teammates: teammates.map(peer => ({ ...peer, model: config.providers.find(p => p.speakerId === peer.id).model })),
    messages: [{ id: 'u1', speakerId: 'user', text: '先考虑覆盖人数。' }] };
  // A changed model applies to new rooms. This room keeps the model it opened with.
  await configure({ ...env, OPENAI_MODEL: 'new-openai-model-for-next-room' });
  assert.equal(getMultiModelConfig().providers.find(p => p.speakerId === 'zhou').model, 'new-openai-model-for-next-room');
  const targets = [
    ['lin', 'https://api.deepseek.com/chat/completions', 'fixture-ds', 'ds-pinned'],
    ['zhou', 'https://api.openai.com/v1/chat/completions', 'fixture-oa', 'oa-pinned'],
    ['xu', 'https://api.x.ai/v1/chat/completions', 'fixture-xai', 'xai-pinned'],
  ];
  let expected;
  let reviewing = false;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    const [id, endpoint, key, model] = expected;
    assert.equal(String(url), endpoint);
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + key);
    const body = JSON.parse(init.body);
    assert.equal(body.model, model);
    assert.doesNotMatch(init.body, /fixture-/);
    const input = JSON.parse(body.messages.at(-1).content);
    assert.deepEqual(input.messages.map(m => m.text), session.messages.map(m => m.text));
    const review = {summary:'讨论提出了比较标准。', items:[{title:'比较依据', observation:'提出覆盖人数。',
      suggestion:'可以再补充一个理由。', evidence:[{id:'u1',quote:'覆盖人数'}]}]};
    if (!reviewing) assert.equal(input.speaker.id, id);
    return Response.json({ choices: [{ message: { content: reviewing ? JSON.stringify(review) : id + ' 的回应' } }] });
  });
  for (const target of targets) {
    expected = target;
    const text = await generateTurn({ session, speakerId: target[0] });
    session.messages.push({ id: 'msg-' + target[0], speakerId: target[0], text });
  }
  reviewing = true;
  expected = targets[0];
  const result = await generateReview({ session });
  assert.deepEqual(result.items[0].evidenceIds, ['u1']);
  assert.equal(fetch.mock.callCount(), 4);
});

test('为其他网关配置的共享凭据不会用于 DeepSeek 官方接口', async () => {
  await configure({ LLM_BASE_URL: 'https://example.invalid/v1', LLM_MODEL:'custom-model', LLM_API_KEY:'fixture-other',
    OPENAI_API_KEY:'fixture-openai', XAI_API_KEY:'fixture-xai' });
  const { getMultiModelConfig, resolveMultiProvider } = await import('../lib/providers.mjs');
  const config = getMultiModelConfig();
  assert.equal(config.ready, false);
  assert.equal(config.providers.find(p => p.speakerId === 'zhou').configured, true);
  assert.equal(config.providers.find(p => p.speakerId === 'lin').configured, false);
  assert.throws(() => resolveMultiProvider('lin'));
});
