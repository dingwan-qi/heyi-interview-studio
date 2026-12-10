import assert from 'node:assert/strict';
import test from 'node:test';
import { selectRepositoryMaterials } from '../lib/repository-context.mjs';

const corpus = (repository, entries) => ({repository, revision: 'b'.repeat(40), entries});
const room = (prompt, latest, previous = []) => ({
  topic: {prompt}, messages: latest ? [...previous, {speakerId: 'user', text: latest}] : [],
});
const target = 'packages/desktop/src/jobs/handler.ts';
const marker = 'function resumeQueuedWrite() { return storage.complete(); }';
const filler = 'export const task = await nextTask();\n';
const fullText = filler.repeat(2400) + marker + '\n' + filler.repeat(400);
const entries = Array.from({length: 70}, (_, i) => ({name: 'examples/s' + i + '.ts', text: filler.repeat(200)}));
const demo = corpus('team/app', [...entries, {name: target, text: fullText}]);

test('仓库内任何已索引文件及后段符号都能命中，正文保持连续并限定模型输入', () => {
  for (const query of ['请解释 resumeQueuedWrite 的行为', '看看 ' + target + ' 里的 resumeQueuedWrite']) {
    const files = selectRepositoryMaterials([demo], room('分析技术栈', query));
    const [result] = files;
    assert.equal(result.name, target);
    assert.equal(result.revision, demo.revision);
    assert.ok(result.text.includes(marker));
    assert.ok(fullText.includes(result.text));
    assert.ok(result.focusLine.includes('resumeQueuedWrite'));
    assert.equal(result.truncated, true);
    assert.ok(files.reduce((total, f) => total + f.text.length, 0) <= 24000);
    assert.ok(files.length <= 32);
  }
});

test('开场可按题干检索，点名仓库和行号可区分跨仓重名文件，追问可承接上一轮线索', () => {
  const other = corpus('team/other', [{name: target, text: filler.repeat(2800)}]);
  const line = 2401;
  const opening = selectRepositoryMaterials([other, demo], room('请打开 team/app/' + target + '#L' + line));
  assert.equal(opening[0].repository, demo.repository);
  assert.ok(opening[0].text.includes(marker));
  const followup = selectRepositoryMaterials([demo], room('讨论技术选型', '这个方法呢？', [
    {speakerId:'lin', text:'可以先分析 resumeQueuedWrite。'},
  ]));
  assert.equal(followup[0].name, target);
  assert.ok(followup[0].text.includes(marker));
});

test('小仓库可以一次提供全部原文，包括超过旧版 6000 字符的文件', () => {
  const docs = [...entries.slice(0, 16).map(f => ({...f, text: 'hello'})), {name: 'notes.txt', text: '实验'.repeat(3500)}];
  const files = selectRepositoryMaterials([corpus('team/small', docs)], room('介绍这个项目'));
  assert.equal(files.length, docs.length);
  for (const {name, text, truncated} of files) {
    assert.equal(text, docs.find(d => d.name === name).text);
    assert.equal(truncated, false);
  }
});
