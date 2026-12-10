import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, createRoom, handleRoom, HttpError } from './lib/room.mjs';
import { deepSeekOnly, getDeepSeekConfig, getMultiModelConfig } from './lib/providers.mjs';

const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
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

async function readBody(req) {
  if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}`) {
    throw new HttpError(403, '请在本应用页面发起请求。');
  }
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new HttpError(415, '请以 JSON 格式提交。');
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 32_768) throw new HttpError(413, '请求内容过长。');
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

async function serveApi(req, res, path) {
  if (path === '/api/config' && req.method === 'GET') {
    if (deepSeekOnly) return json(res, { ...config, ...getDeepSeekConfig(), multiModel: null });
    return json(res, { ...config, multiModel: getMultiModelConfig() });
  }
  if (path === '/api/sessions' && req.method === 'POST') return json(res, createRoom(await readBody(req)), 201);
  const match = /^\/api\/sessions\/([^/]+)(?:\/(turn|next|interrupt|finish))?$/.exec(path);
  if (!match) throw new HttpError(404, '接口不存在。');
  const [, id, action] = match;
  if (!action && req.method === 'GET') return json(res, await handleRoom(id, 'read'));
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
    if (!(error instanceof HttpError)) console.error('请求处理失败', error.message);
    if (!res.headersSent) json(res, { error: error instanceof HttpError ? error.message : '服务暂时遇到问题，请重试。' }, error.status || 500);
    else res.destroy();
  }
});

server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用，可通过 PORT 设置其他端口。` : error.message);
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  console.log(`AI 群面训练室 http://127.0.0.1:${server.address().port} （${config.mode === 'demo' ? '本地演示' : '模型'}模式）`);
});
