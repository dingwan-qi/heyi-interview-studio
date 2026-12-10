import { readFileSync, statSync } from 'node:fs';
import { parseEnv } from 'node:util';

export class CoachError extends Error {}

const roster = [
  { speakerId: 'lin', provider: 'deepseek', label: 'DeepSeek', base: 'https://api.deepseek.com', prefix: 'DEEPSEEK', defaultModel: 'deepseek-flash' },
  { speakerId: 'zhou', provider: 'openai', label: 'OpenAI', base: 'https://api.openai.com/v1', prefix: 'OPENAI', defaultModel: 'gpt-5.4-mini' },
  { speakerId: 'xu', provider: 'xai', label: 'Grok', base: 'https://api.x.ai/v1', prefix: 'XAI', defaultModel: 'grok-4.7' }
];

const envFile = process.env.HEYI_ENV_FILE || new URL('../.env', import.meta.url);
let cachedFile = {};
let cachedVersion;

function readSettings() {
  try {
    const info = statSync(envFile, { bigint: true, throwIfNoEntry: false });
    const version = info && [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    if (version !== cachedVersion) {
      cachedFile = info ? parseEnv(readFileSync(envFile, 'utf8')) : {};
      cachedVersion = version;
    }
    return cachedFile;
  } catch {
    throw new CoachError('无法读取模型配置，请检查项目的 .env 文件。');
  }
}

// Node's --env-file copies entries into process.env at startup. Keep genuine
// environment overrides and follow later edits/removals of file-backed values.
const startupFile = readSettings();

function setting(file, name) {
  const external = process.env[name];
  const value = external?.trim() && external !== startupFile[name] ? external : file[name];
  return value?.trim() || '';
}

export const deepSeekOnly = setting(startupFile, 'TEAM_MODEL_MODE') === 'deepseek';

function connection(entry, file) {
  const sharedBase = setting(file, 'LLM_BASE_URL').replace(/\/+$/, '');
  const reuseDeepSeek = entry.provider === 'deepseek' &&
    ['https://api.deepseek.com', 'https://api.deepseek.com/v1'].includes(sharedBase);
  const apiKey = setting(file, entry.prefix + '_API_KEY') || (reuseDeepSeek ? setting(file, 'LLM_API_KEY') : '');
  const model = setting(file, entry.prefix + '_MODEL') || (reuseDeepSeek ? setting(file, 'LLM_MODEL') : '') || entry.defaultModel;
  return { base: entry.base, label: entry.label, model, apiKey };
}

export function getMultiModelConfig() {
  const file = readSettings();
  const providers = roster.map(entry => {
    const { model, apiKey } = connection(entry, file);
    return { speakerId: entry.speakerId, provider: entry.provider, label: entry.label, model, configured: Boolean(apiKey) };
  });
  return { ready: providers.every(p => p.configured), providers };
}

export function getDeepSeekConfig() {
  const { apiKey, model } = connection(roster[0], readSettings());
  return { mode: apiKey ? 'model' : 'demo', sharedProvider: 'DeepSeek', sharedModel: model };
}

export function resolveMultiProvider(speakerId, expectedModel) {
  const entry = roster.find(p => p.speakerId === speakerId);
  if (!entry) throw new CoachError('这位队友尚未绑定模型。');
  const target = connection(entry, readSettings());
  if (!target.apiKey) throw new CoachError(`缺少 ${entry.label} 密钥，请在 .env 填写 ${entry.prefix}_API_KEY 后重试。`);
  return { ...target, model: expectedModel || target.model };
}
