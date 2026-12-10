import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';

let coach;
let temporaryDir;
const previous = new Map();

before(async () => {
  temporaryDir = await mkdtemp(join(tmpdir(), 'heyi-deepseek-only-'));
  const file = join(temporaryDir, '.env');
  const settings = {
    TEAM_MODEL_MODE: 'deepseek',
    DEEPSEEK_API_KEY: 'ds-fixture', DEEPSEEK_MODEL: 'ds-room-model',
    OPENAI_API_KEY: 'openai-fixture', OPENAI_MODEL: 'other-openai-model',
    XAI_API_KEY: 'xai-fixture', XAI_MODEL: 'other-xai-model',
    LLM_API_KEY: 'gateway-fixture', LLM_MODEL: 'other-gateway-model',
    LLM_BASE_URL: 'https://unused-gateway.invalid/v1',
  };
  await writeFile(file, Object.entries(settings).map(([k, v]) => k + '=' + v).join('\n'));
  for (const [key, value] of Object.entries({ ...settings, HEYI_ENV_FILE: file })) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  coach = await import('../lib/coach.mjs');
});

after(async () => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (temporaryDir) await rm(temporaryDir, { recursive: true, force: true });
});

function fixture(mode, lineup) {
  const oldModels = { lin: 'retired-ds-model', zhou: 'other-openai-model', xu: 'other-xai-model' };
  return {
    mode, lineup, topic: coach.topics[0], expiresAt: Date.now() + 600000,
    teammates: coach.teammates.map(peer => lineup === 'multi' ? { ...peer, model: oldModels[peer.id] } : peer),
    messages: [{ id: 'u', speakerId: 'user', text: '我倾向先比较覆盖人数。' }],
  };
}

for (const lineup of ['shared', 'multi']) {
  test('仅 DeepSeek 部署使用同一模型完成三人发言及复盘：' + lineup, async t => {
    const room = fixture('model', lineup);
    const speakers = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ds-fixture');
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'ds-room-model');
      const input = JSON.parse(body.messages.at(-1).content);
      speakers.push(input.speaker?.id ?? 'review');
      const review = { summary: '提出了标准。', items: [{ title: '标准', observation: '考虑覆盖人数。',
        suggestion: '再举一个例子。', evidence: [{ id: 'u', quote: '覆盖人数' }] }] };
      return Response.json({ choices: [{ message: { content: input.speaker ? '我同意先明确标准。' : JSON.stringify(review) } }] });
    });
    for (const { id } of room.teammates) await coach.generateTurn({ session: room, speakerId: id });
    const result = await coach.generateReview({ session: room });
    assert.deepEqual(speakers, ['lin', 'zhou', 'xu', 'review']);
    assert.deepEqual(result.items[0].evidenceIds, ['u']);
  });
}

test('已保存的本地演练在仅 DeepSeek 部署中仍可离线继续和复盘', async t => {
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('本地房间不能发出请求'));
  const room = fixture('demo', 'shared');
  assert.ok(await coach.generateTurn({ session: room, speakerId: 'zhou' }));
  const result = await coach.generateReview({ session: room });
  assert.deepEqual(result.items[0].evidenceIds, ['u']);
  assert.equal(network.mock.callCount(), 0);
});
