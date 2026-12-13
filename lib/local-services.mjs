// Opt-in Windows development mode. Never connect to or alter the system MySQL instance.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { createConnection } from 'node:net';


const root = resolve(process.env.LOCALAPPDATA || '.', 'HeyiStudio', 'services');
const mysql = process.env.HEYI_MYSQLD || 'C:/Program Files/MySQL/MySQL Server 8.0/bin/mysqld.exe';
const db = resolve(root, 'mysql');
const init = resolve(root, 'setup.sql');
const secret = () => randomBytes(24).toString('hex');
const launch = (exe, args) => spawn(exe, args, {windowsHide:true, stdio:['pipe','ignore','inherit']});
function listening(port) {
  return new Promise(resolve => {
    const socket = createConnection(port, '127.0.0.1');
    socket.once('error', () => resolve(false));
    socket.once('connect', () => {socket.end(); resolve(true);});
  });
}
export async function startLocalServices() {
  if (process.env.HEYI_LOCAL_SERVICES !== '1') return;
  if (!process.env.LOCALAPPDATA || !existsSync(mysql) || process.env.MYSQL_URL || process.env.REDIS_URL) throw Error('请核对 HEYI_MYSQLD，独立开发模式不可同时设置外部连接。');
  mkdirSync(root, {recursive:true});
  const opts = ['--no-defaults', '--datadir=' + db, '--log-error=' + resolve(root,'mysql.log')];
  if (!existsSync(resolve(db,'mysql'))) {
    const [code] = await once(launch(mysql, [...opts,'--initialize']), 'exit');
    if (code) throw Error('独立 MySQL 初始化失败，请检查 %LOCALAPPDATA%/HeyiStudio/services/mysql.log');
  }
  const credentials = resolve(root,'local.json');
  if (!existsSync(credentials)) writeFileSync(credentials,JSON.stringify({password:secret(), token:secret(), admin:secret()}), {flag:'wx',mode:0o600});
  const {password, token, admin} = JSON.parse(readFileSync(credentials,'utf8'));
  let sql, kv;
  if (!await listening(13316)) {
    writeFileSync(init, [
      "ALTER USER 'root'@'localhost' IDENTIFIED BY '" + admin + "';",
      "CREATE DATABASE IF NOT EXISTS heyi CHARACTER SET utf8mb4;",
      "CREATE USER IF NOT EXISTS 'heyi'@'127.0.0.1' IDENTIFIED BY '" + password + "';",
      "ALTER USER 'heyi'@'127.0.0.1' IDENTIFIED BY '" + password + "';",
      "GRANT SELECT, INSERT, UPDATE, CREATE ON heyi.* TO 'heyi'@'127.0.0.1';"
    ].join('\n') + '\n', {mode:0o600});
    sql = launch(mysql, [...opts, '--init-file='+init, '--bind-address=127.0.0.1','--port=13316',
      '--mysqlx=OFF','--skip-log-bin','--innodb-buffer-pool-size=64M','--max-connections=25']);
  }
  if (!await listening(16389)) {
    kv = launch('wsl.exe', ['-d','Ubuntu','--','sh','-c',
      'cd ~/.local/share/heyi/redis && export LD_LIBRARY_PATH=./usr/lib/x86_64-linux-gnu && exec ./usr/bin/redis-server -']);
    kv.stdin.on('error', () => {});
    kv.stdin.end('bind 127.0.0.1\nport 16389\nsave ""\nappendonly no\nmaxmemory 96mb\nmaxmemory-policy allkeys-lru\nrequirepass '+token+'\n');
  }
  process.once('exit', () => {kv?.kill(); rmSync(init,{force:true});});
  process.env.MYSQL_URL = 'mysql://heyi:'+password+'@127.0.0.1:13316/heyi?charset=utf8mb4';
  process.env.REDIS_URL = 'redis://:'+token+'@127.0.0.1:16389';
  for (let i=0;i<120;i++) {
    if (sql?.exitCode != null || kv?.exitCode != null) break;
    if (await listening(13316) && await listening(16389)) {
      process.env.HEYI_SQL_PUBLIC_KEY = resolve(db,'public_key.pem');
      rmSync(init, {force:true});
      return;
    }
    await pause(250);
  }
  throw Error('请检查独立 MySQL 日志和 WSL Redis 启动状态。');
}
