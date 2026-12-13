import {readFileSync} from 'node:fs';
import { createHash } from 'node:crypto';

let pool, redis;
const prefix = 'heyi:v1:' + createHash('sha256').update(process.env.MYSQL_URL || 'local').digest('hex').slice(0, 16) + ':';
export let databaseEnabled = Boolean(process.env.MYSQL_URL);

export async function connectStorage() {
  databaseEnabled = Boolean(process.env.MYSQL_URL);
  if (databaseEnabled) {
    const {createPool} = await import('mysql2/promise');
    pool = createPool({uri:process.env.MYSQL_URL,serverPublicKey:process.env.HEYI_SQL_PUBLIC_KEY ? readFileSync(process.env.HEYI_SQL_PUBLIC_KEY) : undefined});
    await pool.query(`CREATE TABLE IF NOT EXISTS heyi_rooms (
      id CHAR(36) PRIMARY KEY,
      revision INT UNSIGNED NOT NULL,
      payload JSON NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  }
  if (process.env.REDIS_URL) {
    const {createClient} = await import('redis');
    redis = createClient({url:process.env.REDIS_URL, disableOfflineQueue:true,
      socket:{connectTimeout:1200, reconnectStrategy:n => Math.min(5000, 250 * (n+1))}});
    redis.on('error', () => {});
    redis.connect().catch(() => {});
  }
}

export function storageStatus() {
  return {rooms: pool ? 'mysql' : 'json', cache: redis?.isReady ? 'redis' : 'off'};
}

async function cache(work) {
  if (!redis?.isReady) return;
  let timer;
  try {
    return await Promise.race([work(redis), new Promise(resolve => {timer=setTimeout(resolve, 250);})]);
  } catch { return undefined; }
  finally { clearTimeout(timer); }
}
export async function cached(key) {
  const raw = await cache(client => client.get(prefix + key));
  try { return raw && JSON.parse(raw); } catch { return undefined; }
}
export function remember(key, value, seconds = 900) {
  return cache(client => client.set(prefix + key, JSON.stringify(value), {EX:seconds}));
}

export async function readRoom(id, legacy) {
  if (!pool) return legacy();
  // Only serve an immutable cache entry whose revision MySQL just confirmed.
  if (redis?.isReady) {
    const [[row]] = await pool.execute('SELECT revision FROM heyi_rooms WHERE id=?', [id]);
    if (row) {
      const hit = await cached('room:' + id + ':' + row.revision);
      if (hit?.id === id && hit.revision === row.revision) return hit;
    }
  }
  let [[row]] = await pool.execute('SELECT payload FROM heyi_rooms WHERE id=?', [id]);
  if (!row) {
    const old = legacy();
    await pool.execute('INSERT INTO heyi_rooms (id,revision,payload) VALUES (?,?,?) ON DUPLICATE KEY UPDATE id=id',
      [id, old.revision, JSON.stringify(old)]);
    [[row]] = await pool.execute('SELECT payload FROM heyi_rooms WHERE id=?', [id]);
  }
  const room = row.payload;
  void remember('room:' + id + ':' + room.revision, room);
  return room;
}

export async function writeRoom(room) {
  const args = [room.revision, JSON.stringify(room), room.id];
  if (!room.revision) {
    await pool.execute('INSERT INTO heyi_rooms (revision,payload,id) VALUES (?,?,?)', args);
  } else {
    const [result] = await pool.execute('UPDATE heyi_rooms SET revision=?, payload=? WHERE id=? AND revision=?',
      [...args, room.revision - 1]);
    if (result.affectedRows !== 1) return false;
  }
  void remember('room:' + room.id + ':' + room.revision, room);
  return true;
}

export async function closeStorage() {
  if (redis?.isOpen) redis.destroy();
  await pool?.end();
}
