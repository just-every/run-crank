// Serve the built Worker on a dedicated Linux host. Workerd's emulator and
// control bindings stay on loopback behind the public HTTPS socket.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:https';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { rootCertificates } from 'node:tls';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';

const cron = '* * * * *';
const minute = 60_000;
const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

class ConfigurationError extends Error {}

function parseSettings(value) {
  const { AUTH_ORIGIN, LISTEN_HOST = '0.0.0.0', ...settings } = value;
  const origin = URL.canParse(AUTH_ORIGIN ?? '') ? new URL(AUTH_ORIGIN) : null;
  if (origin?.protocol !== 'https:' || origin.origin !== AUTH_ORIGIN) {
    throw new ConfigurationError('AUTH_ORIGIN must be an HTTPS origin without a trailing slash.');
  }
  if (!isIP(LISTEN_HOST)) throw new ConfigurationError('LISTEN_HOST must be a local interface IP address.');
  for (const [name, binding] of Object.entries(settings)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || /^(AUTH_|RER_)/.test(name) || typeof binding !== 'string') {
      throw new ConfigurationError('Use string Worker bindings in the settings file. AUTH_ and RER_ bindings are reserved.');
    }
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(settings.OWNER_EMAIL ?? '')) {
    throw new ConfigurationError('OWNER_EMAIL must be a valid owner mailbox.');
  }
  for (const name of ['SESSION_SECRET', 'INSTALLATION_KEY']) {
    if ((settings[name]?.length ?? 0) < 32) throw new ConfigurationError(name + ' must be at least 32 characters.');
  }
  if (settings.SETUP_TOKEN !== undefined && settings.SETUP_TOKEN.length < 32) {
    throw new ConfigurationError('SETUP_TOKEN must be at least 32 characters when supplied.');
  }
  if (settings.MAIL_PROVIDER === 'development') throw new ConfigurationError('Use a production mail provider.');
  return { origin, host: LISTEN_HOST, bindings: { ...settings, AUTH_LOCAL: 'false', AUTH_ORIGIN } };
}

async function applyMigrations(db, directory) {
  const files = (await readdir(directory)).filter(file => file.endsWith('.sql')).sort();
  if (!files.length) throw new ConfigurationError('The built service has no D1 migrations.');
  const migrations = await Promise.all(files.map(async name => {
    const sql = await readFile(join(directory, name), 'utf8');
    return { name, sql, hash: createHash('sha256').update(sql).digest('hex') };
  }));
  await db.prepare('CREATE TABLE IF NOT EXISTS _crank_linux_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL)').run();
  const { results: applied } = await db.prepare('SELECT name, sha256 FROM _crank_linux_migrations ORDER BY name').all();
  if (applied.some((row, index) => row.name !== migrations[index]?.name || row.sha256 !== migrations[index].hash)) {
    throw new ConfigurationError('Applied D1 migrations differ from this build. Restore the original migration files.');
  }
  for (const { name, sql, hash } of migrations.slice(applied.length)) {
    try {
      await db.batch([
        ...unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)),
        db.prepare('INSERT INTO _crank_linux_migrations (name, sha256) VALUES (?, ?)').bind(name, hash),
      ]);
    } catch {
      throw new ConfigurationError('Could not apply D1 migration ' + name + '. Check the service storage and migration.');
    }
  }
}

async function modules(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = await Promise.all(entries.map(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? modules(path) : entry.isFile() && /\.m?js$/.test(entry.name) ? [path] : [];
  }));
  return paths.flat();
}

function serve(mf, origin) {
  return async (request, response) => {
    if (request.headers.host?.toLowerCase() !== origin.host || !request.url?.startsWith('/')) {
      response.writeHead(421).end();
      return;
    }
    try {
      const headers = new Headers();
      const connectionHeaders = (request.headers.connection ?? '').toLowerCase().split(',').map(name => name.trim());
      for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined || hopHeaders.includes(name) || connectionHeaders.includes(name) ||
            /^(mf-|cf-|x-forwarded-|forwarded$)/.test(name)) continue;
        for (const item of [value].flat()) headers.append(name, item);
      }
      headers.set('host', origin.host);
      headers.set('cf-connecting-ip', request.socket.remoteAddress);
      const result = await mf.dispatchFetch(origin.origin + request.url, {
        method: request.method, headers, redirect: 'manual',
        ...(!['GET', 'HEAD'].includes(request.method) ? { body: request, duplex: 'half' } : {}),
      });
      response.statusCode = result.status;
      for (const [name, value] of result.headers) {
        // dispatchFetch decodes response compression before returning the stream.
        if (!['set-cookie', 'content-length'].includes(name) && !hopHeaders.includes(name) && !/^mf-/.test(name)) {
          response.setHeader(name, value);
        }
      }
      const cookies = result.headers.getSetCookie();
      if (cookies.length) response.setHeader('set-cookie', cookies);
      if (!result.body) { response.end(); return; }
      const stream = Readable.fromWeb(result.body);
      response.once('close', () => stream.destroy());
      stream.once('error', () => response.destroy());
      stream.pipe(response);
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { 'cache-control': 'no-store' }).end('Crank Worker unavailable');
    }
  };
}

export async function startLinuxService({ root, state, settings, key, cert }) {
  const { origin, host, bindings } = parseSettings(settings);
  const directory = join(root, 'dist/server');
  const config = JSON.parse(await readFile(join(directory, 'wrangler.json'), 'utf8'));
  const [database] = config.d1_databases ?? [];
  if (config.d1_databases?.length !== 1 || database.binding !== 'DB' || config.triggers?.crons?.join() !== cron) {
    throw new ConfigurationError('Expected the Crank D1 binding and per-minute Cron in the emitted build.');
  }
  const entry = resolve(directory, config.main);
  const files = [entry, ...(await modules(directory)).filter(path => path !== entry)];
  const server = createServer({ key, cert, minVersion: 'TLSv1.2' });
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port: 0, cf: false, resourcePersistencePath: state, unsafeLocalExplorer: false,
    workers: [
      {
        name: 'crank', modulesRoot: directory, modules: files.map(path => ({ type: 'ESModule', path })),
        compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
        bindings: { ...config.vars, ...bindings }, d1Databases: { DB: database.database_id },
        assets: { directory: join(root, 'dist/client'), binding: 'ASSETS', routerConfig: { has_user_worker: true }, run_worker_first: true },
        outboundService: 'network',
      },
      {
        name: 'network', modules: true,
        script: 'export default { fetch(request, env) { return env.PUBLIC.fetch(request); } }',
        serviceBindings: { PUBLIC: { network: { allow: ['public'], tlsOptions: { trustBrowserCas: true, trustedCertificates: [...rootCertificates] } } } },
      },
    ],
  }));
  let timer, active, stopping = false;
  const close = async () => {
    stopping = true;
    clearTimeout(timer);
    await new Promise(resolveClose => server.close(resolveClose));
    await active;
    await mf.dispose();
  };
  try {
    await mf.ready;
    await applyMigrations(await mf.getD1Database('DB', 'crank'), join(root, 'migrations/core'));
    const health = await mf.dispatchFetch(origin.origin + '/health');
    await health.body?.cancel();
    if (!health.ok) throw new ConfigurationError('The migrated Worker did not pass /health.');
    const worker = await mf.getWorker('crank');
    server.on('request', serve(mf, origin));
    await new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(Number(origin.port || 443), host, resolveListen);
    });
    async function tick() {
      const time = Math.floor(Date.now() / minute) * minute;
      try {
        const result = await worker.scheduled({ cron, scheduledTime: time });
        if (result?.outcome && result.outcome !== 'ok') throw new Error('Scheduled handler failed');
      } catch {
        console.error('Crank scheduled pass failed. See Operations for persisted outcomes.');
      } finally {
        // The scheduler reads due rows from D1 and idempotently admits each
        // occurrence. Startup and late wake-ups do not need an in-memory cursor.
        if (!stopping) timer = setTimeout(run, Math.max(0, time + minute - Date.now()));
      }
    }
    const run = () => { active = tick(); };
    run();
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] === import.meta.filename) {
  try {
    const { CREDENTIALS_DIRECTORY: credentials, STATE_DIRECTORY: state } = process.env;
    if (!credentials || !state) throw new ConfigurationError('Start this service with the installed crank.service unit.');
    const root = resolve(import.meta.dirname, '../..');
    const [settings, key, cert] = await Promise.all(['settings.json', 'tls.key', 'tls.crt'].map(name => readFile(join(credentials, name))));
    const service = await startLinuxService({ root, state, settings: JSON.parse(settings), key, cert });
    const stop = () => { void service.close().catch(() => { process.exitCode = 1; }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (process.env.NOTIFY_SOCKET) execFileSync('/usr/bin/systemd-notify', ['--ready']);
    console.log('Crank is serving HTTPS.');
  } catch (error) {
    console.error(error instanceof ConfigurationError ? error.message : 'Crank failed to start. Check the settings, TLS files, build and service storage.');
    process.exit(1);
  }
}
