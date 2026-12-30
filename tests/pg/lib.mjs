import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const IS_WIN = process.platform === 'win32';
const DEFAULT_PG_BIN = 'C:/Program Files/PostgreSQL/16/bin';
const REQUIRED_BINS = ['initdb', 'pg_ctl', 'psql', 'pg_dump', 'pg_restore'];

function exeName(base) {
  return IS_WIN ? `${base}.exe` : base;
}

function buildBins(binDir) {
  return {
    binDir,
    initdb: path.join(binDir, exeName('initdb')),
    pgCtl: path.join(binDir, exeName('pg_ctl')),
    psql: path.join(binDir, exeName('psql')),
    pgDump: path.join(binDir, exeName('pg_dump')),
    pgRestore: path.join(binDir, exeName('pg_restore')),
  };
}

function hasAllBins(binDir) {
  return Boolean(binDir) && REQUIRED_BINS.every((b) => fs.existsSync(path.join(binDir, exeName(b))));
}

function candidatePgDirs() {
  const pathDirs = (process.env.PATH || process.env.Path || '')
    .split(path.delimiter)
    .filter(Boolean);
  if (IS_WIN) {
    return [
      'C:/Program Files/PostgreSQL/16/bin',
      'C:/Program Files/PostgreSQL/17/bin',
      ...pathDirs,
    ];
  }
  return [
    ...pathDirs,
    '/usr/lib/postgresql/17/bin',
    '/usr/lib/postgresql/16/bin',
    '/opt/homebrew/opt/postgresql@17/bin',
    '/opt/homebrew/opt/postgresql@16/bin',
    '/usr/local/opt/postgresql@16/bin',
    path.join(os.homedir(), 'pg16', 'bin'),
  ];
}

// يكتشف مجلد ثنائيات PostgreSQL تلقائياً عبر PG_BIN أو PATH أو المسارات القياسية لـ Windows/Linux/macOS
export function resolvePgBin() {
  if (process.env.PG_BIN) {
    const bins = buildBins(process.env.PG_BIN);
    for (const [k, p] of Object.entries(bins)) {
      if (k === 'binDir') continue;
      if (!fs.existsSync(p)) {
        throw new Error(`Missing PostgreSQL binary (${k}): ${p}`);
      }
    }
    return bins;
  }
  const seen = new Set();
  for (const dir of candidatePgDirs()) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    if (hasAllBins(dir)) return buildBins(dir);
  }
  const fallback = buildBins(DEFAULT_PG_BIN);
  for (const [k, p] of Object.entries(fallback)) {
    if (k === 'binDir') continue;
    if (!fs.existsSync(p)) {
      throw new Error(`Missing PostgreSQL binary (${k}): ${p} (set PG_BIN or add PostgreSQL >=16 bin to PATH)`);
    }
  }
  return fallback;
}

export function cleanEnv(extra = {}) {
  const env = {
    PATH: process.env.PATH || process.env.Path || '',
    PGCLIENTENCODING: 'UTF8',
  };
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.LD_LIBRARY_PATH) env.LD_LIBRARY_PATH = process.env.LD_LIBRARY_PATH;
  if (process.env.DYLD_LIBRARY_PATH) env.DYLD_LIBRARY_PATH = process.env.DYLD_LIBRARY_PATH;
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.TEMP) env.TEMP = process.env.TEMP;
  if (process.env.TMP) env.TMP = process.env.TMP;
  if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC;
  return { ...env, ...extra };
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

export function runExecFile(binPath, args, { env = {}, input = undefined, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return execFileSync(binPath, args, {
    env: cleanEnv(env),
    encoding: 'utf8',
    input,
    maxBuffer,
  });
}

export function runExecFileAsync(binPath, args, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, args, {
      env: cleanEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (c) => stdout.push(c));
    child.stderr.on('data', (c) => stderr.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

export function safeRemoveTempDir(targetPath, expectedPrefix = 'qayd-pg-') {
  if (!targetPath) return;
  const resolvedTmp = path.resolve(os.tmpdir());
  const resolvedTarget = path.resolve(targetPath);
  const base = path.basename(resolvedTarget);
  if (!resolvedTarget.startsWith(resolvedTmp + path.sep) || !base.startsWith(expectedPrefix)) {
    throw new Error(`Refusing to remove unsafe temp path: ${resolvedTarget}`);
  }
  fs.rmSync(resolvedTarget, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
}

export async function createTempPgCluster({ prefix = 'cluster', user = 'postgres', options = '' } = {}) {
  const pg = resolvePgBin();
  const port = await getFreePort();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `qayd-pg-${prefix}-`));
  const dataDir = path.join(workDir, 'data');
  const sqlDir = path.join(workDir, 'sql');
  const logFile = path.join(workDir, 'pg.log');
  fs.mkdirSync(sqlDir, { recursive: true });

  let started = false;
  let seq = 0;

  try {
    runExecFile(pg.initdb, ['-D', dataDir, '-U', user, '-A', 'trust', '-E', 'UTF8', '--locale=C']);
    // على Linux وmacOS: المقبس داخل مجلد العنقود المؤقت، لأن المجلد الافتراضي (/var/run/postgresql) لا يُكتب بلا root.
    // الاتصال كله عبر TCP على 127.0.0.1، فالمقبس لا يُستعمل. ويندوز بلا مقابس unix.
    const socket = process.platform === 'win32' ? '' : ` -c unix_socket_directories=${workDir}`;
    execFileSync(
      pg.pgCtl,
      ['-D', dataDir, '-l', logFile, '-o', `-p ${port} -c listen_addresses=127.0.0.1${socket} ${options}`, '-w', 'start'],
      { env: cleanEnv(), stdio: 'ignore' }
    );
    started = true;
  } catch (err) {
    if (started) {
      try {
        execFileSync(pg.pgCtl, ['-D', dataDir, '-m', 'fast', '-w', 'stop'], { env: cleanEnv(), stdio: 'ignore' });
      } catch {}
    }
    safeRemoveTempDir(workDir, 'qayd-pg-');
    throw err;
  }

  function psqlFile(srcFilePath, { db = 'postgres', relName = null, dbUser = user, extraEnv = {} } = {}) {
    const destName = relName || `f_${++seq}_${path.basename(srcFilePath)}`;
    const safeDest = path.join(sqlDir, destName.replace(/[^a-zA-Z0-9._/-]/g, '_'));
    fs.mkdirSync(path.dirname(safeDest), { recursive: true });
    fs.copyFileSync(srcFilePath, safeDest);
    return runExecFile(
      pg.psql,
      ['-h', '127.0.0.1', '-p', String(port), '-U', dbUser, '-d', db, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', safeDest],
      { env: extraEnv }
    );
  }

  function psql(sql, { db = 'postgres', dbUser = user, tuplesOnly = false, extraEnv = {} } = {}) {
    const tmpSql = path.join(sqlDir, `inline_${++seq}.sql`);
    fs.writeFileSync(tmpSql, sql, 'utf8');
    const args = ['-h', '127.0.0.1', '-p', String(port), '-U', dbUser, '-d', db, '-X', '-q', '-v', 'ON_ERROR_STOP=1'];
    if (tuplesOnly) args.push('-t', '-A');
    args.push('-f', tmpSql);
    return runExecFile(pg.psql, args, { env: extraEnv });
  }

  function createDatabase(dbName, { template = null } = {}) {
    const safeName = `"${String(dbName).replace(/"/g, '""')}"`;
    const tplClause = template ? ` TEMPLATE "${String(template).replace(/"/g, '""')}"` : '';
    psql(`CREATE DATABASE ${safeName}${tplClause};`);
  }

  function dropDatabase(dbName) {
    const safeName = `"${String(dbName).replace(/"/g, '""')}"`;
    psql(`DROP DATABASE IF EXISTS ${safeName};`);
  }

  function stop() {
    if (started) {
      started = false;
      try {
        execFileSync(pg.pgCtl, ['-D', dataDir, '-m', 'fast', '-w', 'stop'], { env: cleanEnv(), stdio: 'ignore' });
      } catch {}
    }
    safeRemoveTempDir(workDir, 'qayd-pg-');
  }

  return {
    pg,
    host: '127.0.0.1',
    port,
    user,
    workDir,
    dataDir,
    sqlDir,
    psql,
    psqlFile,
    createDatabase,
    dropDatabase,
    stop,
  };
}

export function listMigrationFiles(migrationsDir) {
  return fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d+.*\.sql$/i.test(f))
    .sort();
}
