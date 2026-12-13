import {startLocalServices} from './lib/local-services.mjs';
import {connectStorage,storageStatus} from './lib/database.mjs';
import {warmVectors,vectorStatus} from './lib/vectors.mjs';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, createRoom, handleRoom, HttpError } from './lib/room.mjs';
import { deepSeekOnly, getDeepSeekConfig, getMultiModelConfig } from './lib/providers.mjs';
import { prepareUploads, MaterialError } from './lib/materials.mjs';
import { importRepository } from './lib/repository.mjs';
import { getRepositoryCorpus, getRepositoryFile, saveRepositoryCorpus } from './lib/repository-store.mjs';

const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
let activeImport;
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

function json(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readBody(req, maxBytes = 32_768) {
  if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}`) {
    throw new HttpError(403, '请在本应用页面发起请求。');
  }
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new HttpError(415, '请以 JSON 格式提交。');
  }
  let bytes = 0;
  if (Number(req.headers['content-length']) > maxBytes) throw new HttpError(413, '请求内容过长。');
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new HttpError(413, '请求内容过长。');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new HttpError(400, '提交的数据格式有误。');
  }
}

async function importCatalog(url, revision) {
  const key = JSON.stringify([url, revision]);
  if (activeImport) {
    if (activeImport.key === key) return activeImport.result;
    throw new HttpError(429, '另一份仓库快照正在读取，请稍后重试。');
  }
  const result = importRepository(url, { revision }).then(imported => ({
    catalog: saveRepositoryCorpus(imported), files: [], notice: imported.notice,
  }));
  activeImport = { key, result };
  try { return await result; }
  finally { activeImport = null; }
}

async function serveApi(req, res, path) {
  if (path === '/api/status' && req.method === 'GET') {
    return json(res, {...storageStatus(), vectors:vectorStatus()});
  }
  if (path === '/api/config' && req.method === 'GET') {
    if (deepSeekOnly) return json(res, { ...config, ...getDeepSeekConfig(), multiModel: null });
    return json(res, { ...config, multiModel: getMultiModelConfig() });
  }
  if (path === '/api/materials/files' && req.method === 'POST') {
    const { files } = await readBody(req, 1100 * 1024);
    return json(res, prepareUploads(files));
  }
  if (path === '/api/materials/repository' && req.method === 'POST') {
    const { url, revision } = await readBody(req);
    try {
      return json(res, await importCatalog(url, revision));
    } catch (error) {
      if ([400, 403, 404, 413, 422, 429, 502, 503, 504].includes(error.status)) {
        throw new HttpError(error.status, error.message);
      }
      throw new HttpError(502, '仓库读取失败，请检查 GitHub 连接或改为上传相关文件。');
    }
  }
  if (path === '/api/materials/catalog' && req.method === 'POST') {
    const { id } = await readBody(req);
    return json(res, { paths: getRepositoryCorpus(id).entries.map(file => file.name) });
  }
  if (path === '/api/materials/source' && req.method === 'POST') {
    const { id, name } = await readBody(req);
    return json(res, getRepositoryFile(id, name));
  }
  if (path === '/api/sessions' && req.method === 'POST') return json(res, await createRoom(await readBody(req, 256 * 1024)), 201);
  const match = /^\/api\/sessions\/([^/]+)(?:\/(turn|next|interrupt|finish|repository))?$/.exec(path);
  if (!match) throw new HttpError(404, '接口不存在。');
  const [, id, action] = match;
  if (!action && req.method === 'GET') return json(res, await handleRoom(id, 'read'));
  if (action === 'next' && req.method === 'POST' && req.headers.accept === 'text/event-stream') {
    const body = await readBody(req);
    res.writeHead(200, {'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no'});
    res.flushHeaders();
    const emit = value => { if (!res.destroyed) res.write('data: '+JSON.stringify(value)+'\n\n'); };
    try {
      const room = await handleRoom(id,action,body,emit);
      emit({room});
    } catch (error) {
      emit({error:error instanceof HttpError ? error.message : '本轮生成失败，请重试。'});
    }
    return res.end();
  }
  if (action && req.method === 'POST') return json(res, await handleRoom(id, action, await readBody(req)));
  throw new HttpError(405, '不支持此请求方法。');
}

function isWithin(root, file) {
  const rel = relative(root, file);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function serveFile(req, res, path) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '不支持此请求方法。');
  const parts = path.split('/').filter(Boolean);
  if (parts.some(part => part.startsWith('.') || /[\\:\x00]/.test(part))) throw new HttpError(404, '找不到这个文件。');
  let file;
  let info;
  try {
    const root = await realpath(publicDir);
    file = await realpath(resolve(root, ...(parts.length ? parts : ['index.html'])));
    if (!isWithin(root, file)) throw new Error();
    info = await stat(file);
    if (!info.isFile()) throw new Error();
  } catch {
    throw new HttpError(404, '找不到这个文件。');
  }
  res.writeHead(200, {
    'Content-Type': types[extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': info.size, 'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  const stream = createReadStream(file);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

const port = Number(process.env.PORT ?? 4173);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT 需要是有效的端口号。');

const server = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    // Restrict browser origins that resolve to loopback through DNS rebinding.
    if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host || '')) {
      throw new HttpError(403, '请通过本机地址访问训练室。');
    }
    let path;
    try { path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
    catch { throw new HttpError(400, '请求地址有误。'); }
    if (path.startsWith('/api/')) await serveApi(req, res, path);
    else await serveFile(req, res, path);
  } catch (error) {
    const expected = error instanceof HttpError || error instanceof MaterialError;
    if (!expected) console.error('请求处理失败', error.message);
    if (!res.headersSent) json(res, { error: expected ? error.message : '服务暂时遇到问题，请重试。' }, expected ? error.status : 500);
    else res.destroy();
  }
});

server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用，可通过 PORT 设置其他端口。` : error.message);
  process.exitCode = 1;
});
try {
  await startLocalServices();
  await connectStorage();
  warmVectors();
} catch (error) {
  console.error('启动失败，请检查数据库连接与本地服务。',error.code || error.message);
  process.exit(1);
}
server.listen(port, '127.0.0.1', () => {
  console.log(`AI 群面训练室 http://127.0.0.1:${server.address().port} （${config.mode === 'demo' ? '本地演示' : '模型'}模式）`);
});
