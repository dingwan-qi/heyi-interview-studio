import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// Keep this test worker independent of the user's local provider keys.
process.env.HEYI_ENV_FILE = join(tmpdir(), 'heyi-unused-' + randomUUID() + '.env');

async function loadCoach(configured) {
  const config = {
    LLM_API_KEY: configured ? 'test-only' : '',
    LLM_MODEL: configured ? 'test-model' : '',
    LLM_BASE_URL: 'https://test-provider.invalid/v1'
  };
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  try {
    return await import(configured ? '../lib/coach.mjs?test-model' : '../lib/coach.mjs?test-demo');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const { generateReview, generateTurn, topics } = await loadCoach(true);
const unconfiguredCoach = await loadCoach(false);
const humanText = '我的建议是优先保障通行，再考虑覆盖人数。';
const peerText = '两个标准冲突时要怎么取舍？';
const session = {
  topic: topics[0],
  expiresAt: Date.now() + 600000,
  messages: [
    { id: 'u1', speakerId: 'user', text: humanText },
    { id: 'a1', speakerId: 'zhou', text: peerText }
  ]
};

function stubReview(t, evidence) {
  const content = JSON.stringify({
    summary: '你提出了选择原则。',
    items: [{ title: '排序依据', observation: '你提出了比较标准。', suggestion: '给出一个例子。', evidence }]
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content } }] }));
}

test('复盘保留可追溯到真人原文片段的发言 ID', async t => {
  stubReview(t, [{ id: 'u1', quote: '优先保障通行' }]);
  const review = await generateReview({ session });
  assert.deepEqual(review.items[0].evidenceIds, ['u1']);
});

for (const [name, evidence] of [
  ['使用真人 ID 但伪造引文', [{ id: 'u1', quote: '优先考虑食堂的人流量' }]],
  ['把队友的原话当作用户证据', [{ id: 'a1', quote: peerText }]],
  ['把真人原话关联到不存在的 ID', [{ id: 'missing', quote: humanText }]]
]) {
  test('拒绝' + name, async t => {
    stubReview(t, evidence);
    await assert.rejects(generateReview({ session }), /可核对的原话/);
  });
}

test('只有队友发言时不调用模型，也不给出缺少依据的表现评价', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('不应调用模型'));
  const review = await generateReview({ session: { ...session, messages: [session.messages[1]] } });
  assert.deepEqual(review.items, []);
  assert.match(review.summary, /没有记录到你的发言/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('上游故障可见，发言和复盘均不返回示范内容', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await assert.rejects(generateTurn({ session, speakerId: 'lin' }), /HTTP 503/);
  await assert.rejects(generateReview({ session }), /HTTP 503/);
});

test('服务已配置密钥时，恢复本地房间依然完全离线', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('示范房间的文本不能发往模型'));
  const restored = { ...session, mode: 'demo' };
  const turn = await generateTurn({ session: restored, speakerId: 'lin' });
  assert.ok(turn.length > 0);
  assert.deepEqual((await generateReview({ session: restored })).items[0].evidenceIds, ['u1']);
  assert.equal(fetch.mock.callCount(), 0);
});

test('恢复模型房间时缺少模型配置会明确报错', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('缺少模型配置时不能发起请求'));
  const restored = { ...session, mode: 'model' };
  await assert.rejects(unconfiguredCoach.generateTurn({ session: restored, speakerId: 'zhou' }), /配置 LLM_API_KEY 和 LLM_MODEL/);
  await assert.rejects(unconfiguredCoach.generateReview({ session: restored }), /配置 LLM_API_KEY 和 LLM_MODEL/);
  assert.equal(fetch.mock.callCount(), 0);
});

const poetrySession = {
  ...session,
  topic: { id: 'custom', title: '诗展要不要设主题？', prompt: '校内诗展要不要设主题？请说说理由。' },
  teammates: [
    { id: 'lin', name: '林澈', role: '分析型', personality: '温和，先听完每个人的想法' },
    { id: 'zhou', name: '周宁', role: '质疑型', personality: '直接，开门见山给结论' },
    { id: 'xu', name: '许言', role: '协调型', personality: '' }
  ],
  messages: [{ id: 'poem1', speakerId: 'user', text: '我希望作者可以自由投稿。' }]
};

test('本场题目和当前队友性格作为数据传给模型，每名队友只接收自己的设定', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: '可以先讨论一下自由投稿的边界。' } }] });
  });
  for (const person of poetrySession.teammates) {
    await generateTurn({ session: poetrySession, speakerId: person.id });
  }
  await generateTurn({ session, speakerId: 'xu' }); // saved before per-room teammates
  for (const [index, request] of requests.slice(0, 3).entries()) {
    const [system, user] = request.messages;
    const input = JSON.parse(user.content);
    const person = poetrySession.teammates[index];
    assert.equal(input.topic, poetrySession.topic.prompt);
    assert.equal(input.speaker.id, person.id);
    assert.equal(input.speaker.name, person.name);
    if (person.personality) assert.equal(input.speaker.personality, person.personality);
    for (const other of poetrySession.teammates.filter(p => p.personality)) {
      assert.ok(!system.content.includes(other.personality));
      if (other.id !== person.id) assert.ok(!user.content.includes(other.personality));
    }
  }
  const unchanged = JSON.parse(requests[3].messages[1].content);
  assert.deepEqual(unchanged.speaker, JSON.parse(requests[2].messages[1].content).speaker);
  assert.ok(unchanged.speaker.personality);
  assert.equal(unchanged.topic, topics[0].prompt);
});

test('复盘收到自定义题目和本场队友设定，并保留对应的真人证据', async t => {
  const evidence = [{ id: 'poem1', quote: '自由投稿' }];
  let captured;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    captured = JSON.parse(JSON.parse(init.body).messages[1].content);
    const content = JSON.stringify({ summary: '你明确表达了优先考虑的目标。', items: [
      { title: '解释理由', observation: '你提出自由投稿。', suggestion: '可以说说原因。', evidence }
    ] });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const review = await generateReview({ session: poetrySession });
  assert.deepEqual(review.items[0].evidenceIds, ['poem1']);
  assert.equal(captured.topic, poetrySession.topic.prompt);
  assert.deepEqual(captured.teammates, poetrySession.teammates);
});

test('自定义题目离线开场和接话都可练习，常用性格产生不同的回应', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('本地演练不能调用模型'));
  const practice = { ...poetrySession, mode: 'demo' };
  const opening = await generateTurn({ session: { ...practice, messages: [] }, speakerId: 'lin' });
  assert.ok(opening.includes(practice.topic.prompt));
  const gentle = await generateTurn({ session: practice, speakerId: 'lin' });
  const direct = await generateTurn({ session: practice, speakerId: 'zhou' });
  assert.match(gentle, /先听听/);
  assert.match(direct, /直接/);
  for (const text of [gentle, direct]) {
    assert.ok(text.includes(practice.messages[0].text));
    assert.doesNotMatch(text, /消防|自习|补水|同步/);
  }
  assert.deepEqual((await generateReview({ session: practice })).items[0].evidenceIds, ['poem1']);
});
