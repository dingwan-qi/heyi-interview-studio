import { databaseEnabled, readRoom, writeRoom } from './database.mjs';
import { discussionGraph } from './discussion-graph.mjs';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoachError, getPracticeMode, teammates, topics } from './coach.mjs';
import { deepSeekOnly, getMultiModelConfig } from './providers.mjs';
import { validateMaterials } from './materials.mjs';
import { roomRepositories } from './repository-store.mjs';

export const config = { get mode() { return getPracticeMode(); }, topics, teammates, durations: [10, 15, 20] };
const dataDir = resolve(process.env.DATA_DIR || fileURLToPath(new URL('../.data/', import.meta.url)));
const activeTasks = new Map();
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxTurnLength = 2000;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function load(id) {
  if (!idPattern.test(id)) throw new HttpError(404, '找不到这场讨论。');
  try {
    const room = await readRoom(id, () => JSON.parse(readFileSync(join(dataDir, `${id}.json`), 'utf8')));
    room.lineup ??= 'shared';
    room.materials ??= [];
    room.repositories ??= [];
    room.repositoryReads ??= [];
    room.teammates ??= roomTeammates();
    if (deepSeekOnly && room.status === 'active' && room.lineup === 'multi') {
      // Preserve the original attribution before removing the old active roster.
      for (const message of room.messages) {
        const peer = room.teammates.find(member => member.id === message.speakerId);
        if (peer?.model) message.model ??= peer.model;
      }
      room.lineup = 'shared';
      room.teammates = room.teammates.map(({ provider, model, modelLabel, ...peer }) => peer);
    }
    return room;
  } catch (error) {
    if (error.code === 'ENOENT') throw new HttpError(404, '找不到这场讨论。');
    throw error;
  }
}

async function save(room) {
  const conflict = () => new HttpError(409, '讨论状态已更新，请重试。');
  if (databaseEnabled) {
    if (!await writeRoom(room)) throw conflict();
    return room;
  }
  mkdirSync(dataDir, { recursive: true });
  const target = join(dataDir, `${room.id}.json`);
  if (room.revision && JSON.parse(readFileSync(target, 'utf8')).revision !== room.revision - 1) throw conflict();
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(room), { mode: 0o600 });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  return room;
}

function snapshot(room) {
  const { requests, ...view } = room;
  return view;
}

function roomTopic(id, customTopic) {
  if (id !== 'custom') {
    const preset = topics.find(item => item.id === id);
    if (!preset) throw new HttpError(400, '请选择有效的讨论题目。');
    return preset;
  }
  if (typeof customTopic !== 'string' || !customTopic.trim() || customTopic.length > 2000) {
    throw new HttpError(400, '请输入 1 到 2000 个字符的讨论题目。');
  }
  const prompt = customTopic.trim();
  const firstLine = Array.from(prompt.split(/[\r\n]/, 1)[0].trim());
  const title = firstLine.slice(0, 32).join('') + (firstLine.length > 32 ? '…' : '');
  return { id: 'custom', category: '自定义', title, prompt };
}

function roomTeammates(personalities = {}) {
  if (!personalities || typeof personalities !== 'object' || Array.isArray(personalities) ||
      Object.keys(personalities).some(id => !teammates.some(person => person.id === id))) {
    throw new HttpError(400, '队友设置中含有无效成员或格式。');
  }
  return teammates.map(person => {
    const value = Object.hasOwn(personalities, person.id) ? personalities[person.id] : '';
    if (typeof value !== 'string' || value.length > 200) {
      throw new HttpError(400, `${person.name}的性格设定需为 200 个字符以内的文字。`);
    }
    return { ...person, personality: value.trim() };
  });
}

export async function createRoom({ topicId, customTopic, personalities, durationMinutes, lineup = 'shared', materials, repositories }) {
  if (!config.durations.includes(durationMinutes)) throw new HttpError(400, '请选择有效的讨论时长。');
  if (lineup !== 'shared' && lineup !== 'multi') throw new HttpError(400, '请选择有效的模型阵容。');
  const topic = roomTopic(topicId, customTopic);
  const members = roomTeammates(personalities);
  if (lineup === 'multi') {
    if (deepSeekOnly) throw new HttpError(400, '当前训练室只使用 DeepSeek，请刷新训练准备页后重新开场。');
    const { ready, providers } = getMultiModelConfig();
    if (!ready) {
      const missing = providers.filter(p => !p.configured)
        .map(p => `${members.find(m => m.id === p.speakerId).name}（${p.label}）`);
      throw new HttpError(400, `请在 .env 中填写${missing.join('、')}的 API Key，再开始三模型讨论。`);
    }
    for (const member of members) {
      const { provider, label, model } = providers.find(p => p.speakerId === member.id);
      Object.assign(member, { provider, modelLabel: label, model });
    }
  }
  const catalogs = roomRepositories(repositories);
  const excerpts = validateMaterials(materials).filter(file =>
    !catalogs.some(catalog => catalog.repository.toLowerCase() === file.repository?.toLowerCase()));
  return snapshot(await save({
    id: randomUUID(), topic, durationMinutes, teammates: members, lineup, materials: excerpts,
    repositories: catalogs, repositoryReads: [],
    expiresAt: Date.now() + durationMinutes * 60_000,
    status: 'active', revision: 0, messages: [], review: null, mode: lineup === 'multi' ? 'model' : getPracticeMode(), requests: [],
  }));
}

function cancelTurn(id) {
  const task = activeTasks.get(id);
  if (task?.kind !== 'turn') return;
  activeTasks.delete(id);
  task.controller.abort();
}

async function attachRepository(room, id) {
  if (room.repositories.some(repo => repo.id === id)) return snapshot(room);
  const catalogs = roomRepositories([...room.repositories.map(repo => repo.id), id]);
  const added = catalogs.at(-1);
  if (!room.materials.some(file => file.repository?.toLowerCase() === added.repository.toLowerCase() && file.revision === added.revision)) {
    throw new HttpError(400, '当前讨论只能补全已导入仓库的同一提交。');
  }
  cancelTurn(room.id);
  room.repositories = catalogs;
  room.revision++;
  return snapshot(await save(room));
}

function recordReads(room, reads) {
  const key = file => JSON.stringify([file.repository, file.revision, file.name]);
  const known = new Set(room.repositoryReads.map(key));
  for (const file of reads) {
    const id = key(file);
    if (!known.has(id)) {
      room.repositoryReads.push(file);
      known.add(id);
    }
  }
}

function addMessage(room, speakerId, text) {
  room.messages.push({ id: randomUUID(), speakerId, text, at: Date.now() });
  room.revision++;
}

async function submit(room, { text, requestId }) {
  const spoken = typeof text === 'string' ? text.trim() : '';
  if (!spoken || spoken.length > maxTurnLength) {
    throw new HttpError(400, `发言需要 1 到 ${maxTurnLength} 个字符。`);
  }
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId)) {
    throw new HttpError(400, '发言缺少有效的请求标识。');
  }
  const existing = room.requests.find(item => item.id === requestId);
  if (existing) {
    if (room.messages.find(item => item.id === existing.messageId)?.text !== spoken) {
      throw new HttpError(409, '同一请求标识不能用于两次不同的发言。');
    }
    return snapshot(room);
  }
  if (room.requests.length >= 250) throw new HttpError(409, '本场讨论的发言记录已满，请结束并查看复盘。');
  cancelTurn(room.id);
  addMessage(room, 'user', spoken);
  room.requests.push({ id: requestId, messageId: room.messages.at(-1).id });
  return snapshot(await save(room));
}

function trackTask(id, kind, deadlineMs, work) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, deadlineMs))]);
  const task = { kind, controller, promise: null };
  activeTasks.set(id, task);
  task.promise = work(signal).finally(() => {
    if (activeTasks.get(id) === task) activeTasks.delete(id);
  });
  return task.promise;
}

async function finish(room) {
  if (room.review) return snapshot(room);
  const pending = activeTasks.get(room.id);
  if (pending?.kind === 'review') return pending.promise;
  cancelTurn(room.id);
  return trackTask(room.id, 'review', 60_000, async signal => {
    if (room.status === 'active') {
      room.status = 'finished';
      room.revision++;
      await save(room);
    }
    let result;
    try {
      result = await discussionGraph.invoke({ action: 'finish', session: snapshot(room) }, { signal });
      signal.throwIfAborted();
    } catch (error) {
      const hint = error instanceof CoachError ? error.message : '这次复盘未能生成。';
      throw new HttpError(502, `${hint}讨论已保存，可以重试复盘。`);
    }
    if (result.memory) room.memory = result.memory;
    room.review = result.review;
    recordReads(room, result.reads);
    room.revision++;
    return snapshot(await save(room));
  });
}

function nextTurn(room, revision, stream) {
  if (!Number.isInteger(revision)) throw new HttpError(400, '缺少有效的讨论版本。');
  if (revision !== room.revision || activeTasks.has(room.id)) return snapshot(room);
  const previousUserIndex = room.messages.findLastIndex(message => message.speakerId === 'user');
  if (room.messages.length - previousUserIndex - 1 >= 2) return snapshot(room);
  return trackTask(room.id, 'turn', Math.min(60_000, room.expiresAt - Date.now()), async signal => {
    let result;
    try {
      result = await discussionGraph.invoke({ action: 'next', session: snapshot(room) }, { signal, configurable: { stream } });
    } catch (error) {
      if (!signal.aborted) throw new HttpError(502, error instanceof CoachError ? error.message : '队友暂时无法回应，请稍后重试。');
    }
    const current = await load(room.id);
    if (current.status === 'finished') return snapshot(current);
    if (Date.now() >= current.expiresAt) return finish(current);
    if (current.revision !== revision) return snapshot(current);
    if (signal.aborted || !result?.text?.trim()) throw new HttpError(502, '队友回应超时或为空，请重试。');
    if (result.memory) current.memory = result.memory;
    addMessage(current, result.speakerId, result.text.trim());
    recordReads(current, result.reads);
    return snapshot(await save(current));
  });
}

const mutations = new Map();
export async function handleRoom(id, action, body, stream) {
  if (!['turn','interrupt','repository'].includes(action)) return dispatch(id,action,body,stream);
  const prior = mutations.get(id) || Promise.resolve();
  const task = prior.catch(()=>{}).then(()=>dispatch(id,action,body,stream));
  mutations.set(id,task);
  try { return await task; }
  finally { if (mutations.get(id)===task) mutations.delete(id); }
}

async function dispatch(id, action, body, stream) {
  const room = await load(id);
  if (action === 'finish') return finish(room);
  if (room.status === 'finished') return snapshot(room);
  if (Date.now() >= room.expiresAt) return finish(room);
  switch (action) {
    case 'repository': return attachRepository(room, body.id);
    case 'read': return snapshot(room);
    case 'turn': return submit(room, body);
    case 'next': return nextTurn(room, body.revision, stream);
    case 'interrupt':
      cancelTurn(id);
      room.revision++;
      return snapshot(await save(room));
    default: throw new HttpError(404, '接口不存在。');
  }
}
