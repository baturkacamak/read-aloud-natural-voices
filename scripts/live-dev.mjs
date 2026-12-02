import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, readlink, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { startLiveDev } from '../../shared-browser-extension-toolkit/scripts/live-dev/server.mjs';

const project = process.cwd();
const config = JSON.parse(await readFile(resolve(project, 'extension-live-dev.json'), 'utf8'));

async function snapshotVideoPage(output) {
  // The worker is bundled once, while src is live-linked. Give that worker a
  // matching copy of the offscreen page so a later source edit cannot change
  // which message protocol the offscreen document understands.
  const paths = [
    'video-export.html', 'video-export.js', 'video-caption.js', 'video-job-store.js', 'audio-export.js',
    'vendor/audio/codecs.js', 'vendor/video/codecs.mjs', 'vendor/video/aac-worker.js',
  ];
  const files = await Promise.all(paths.map(async path => [path, await readFile(resolve(project, 'src', path))]));
  const hash = createHash('sha256');
  for (const [path, bytes] of files) hash.update(path).update(bytes);
  const folder = 'live-dev-video-' + hash.digest('hex').slice(0, 16);
  await Promise.all(files.map(async ([path, bytes]) => {
    const target = resolve(output, folder, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target + '.tmp', bytes);
    await rename(target + '.tmp', target);
  }));
  return folder + '/video-export.html';
}

async function acquireStartupLock() {
  // An abstract socket is released by the kernel even if startup is interrupted.
  const name = createHash('sha256').update(project).digest('hex');
  const socket = createSocketServer(connection => connection.destroy());
  const deadline = Date.now() + 10000;
  while (true) {
    try {
      await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.listen(`\0read-aloud-dev-${name}`, () => {
          socket.removeListener('error', reject);
          resolve();
        });
      });
      return socket;
    } catch (error) {
      socket.removeAllListeners('listening');
      if (error.code !== 'EADDRINUSE') throw error;
      if (Date.now() >= deadline) throw new Error('Another dev startup is still in progress.');
      await delay(50);
    }
  }
}

async function isProjectDev(pid) {
  try {
    const cwd = await readlink(`/proc/${pid}/cwd`);
    if (cwd !== project) return false;
    const executable = basename(await readlink(`/proc/${pid}/exe`));
    if (executable !== 'node' && executable !== 'nodejs') return false;
    const [, script] = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
    return !!script && resolve(cwd, script) === fileURLToPath(import.meta.url);
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) return false;
    throw error;
  }
}

async function stopPreviousDev() {
  if (!config.port) return;
  const { stdout } = await promisify(execFile)('ss', [
    '-4Hltnp', 'sport', '=', `:${config.port}`,
  ], { timeout: 2000 });
  const listeners = stdout.split('\n').filter(line => {
    const address = line.trim().split(/\s+/)[3];
    return address === `127.0.0.1:${config.port}` || address === `0.0.0.0:${config.port}`;
  });
  if (!listeners.length) return;
  const owners = listeners.join('\n').match(/\bpid=\d+/g) ?? [];
  const pid = Number(owners[0]?.slice(4));
  if (listeners.length !== 1 || owners.length !== 1 || !await isProjectDev(pid)) {
    throw new Error(`Port ${config.port} is already in use by another process.`);
  }

  console.log('Stopping the previous dev session…');
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  const deadline = Date.now() + 5000;
  while (await isProjectDev(pid)) {
    if (Date.now() >= deadline) throw new Error('The previous dev session did not shut down in time.');
    await delay(50);
  }
}

const stateDir = resolve(process.env.XDG_STATE_HOME || resolve(homedir(), '.local/state'), 'read-aloud-natural-voices');
const log = resolve(stateDir, 'dev.jsonl');
await mkdir(stateDir, { recursive: true, mode: 0o700 });
await appendFile(log, '', { mode: 0o600 });

const events = new Set([
  'dev.worker', 'reading.click', 'reading.session', 'reading.stopped', 'reading.failed', 'reading.retry',
  'reading.lookup', 'reading.request', 'reading.result', 'reading.selected', 'reading.seek',
  'media.play', 'media.loadedmetadata', 'media.canplay', 'media.waiting', 'media.seeking',
  'media.seeked', 'media.playing', 'media.advanced', 'media.error', 'media.rejected',
  'speech.worker', 'speech.connecting', 'speech.connected', 'speech.connect_failed',
  'speech.sent', 'speech.turn_started', 'speech.first_audio', 'speech.turn_ended',
  'speech.request_failed', 'speech.socket_closed',
]);
const numericFields = ['at', 'tabId', 'session', 'index', 'chars', 'charOffset', 'attempt', 'code',
  'positionMs', 'readyState', 'networkState', 'bytes', 'boundaries', 'paused', 'cached'];
const token = randomBytes(24).toString('hex');
let writes = Promise.resolve();
const server = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/events' || request.headers.authorization !== `Bearer ${token}`) {
    response.writeHead(404).end();
    return;
  }
  try {
    let body = '';
    for await (const chunk of request) {
      body += chunk.toString();
      if (body.length > 2048) {
        response.writeHead(413).end();
        return;
      }
    }
    const data = JSON.parse(body);
    if (!events.has(data?.event)) {
      response.writeHead(400).end();
      return;
    }
    const entry = { event: data.event };
    for (const key of numericFields) {
      if (Number.isFinite(data[key]) || typeof data[key] === 'boolean') entry[key] = data[key];
    }
    if (typeof data.requestId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(data.requestId)) {
      entry.requestId = data.requestId;
    }
    const write = writes.then(() => appendFile(log, JSON.stringify(entry) + '\n', { mode: 0o600 }));
    writes = write.catch(() => console.error('[reading log] Could not write an event.'));
    await write;
    response.writeHead(204).end();
  } catch {
    response.writeHead(400).end();
  }
});

const startupLock = process.platform === 'linux' ? await acquireStartupLock() : null;
let dev;
try {
  if (startupLock) await stopPreviousDev();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  dev = await startLiveDev(config, project);
  const manifestPath = resolve(dev.output, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.host_permissions.push(`${endpoint}/*`);
  const workerPath = resolve(dev.output, manifest.background.service_worker);
  const videoPage = await snapshotVideoPage(dev.output);
  // Give Edge one worker script to replace when the unpacked extension reloads.
  const worker = await build({
    entryPoints: [workerPath],
    bundle: true,
    format: 'esm',
    write: false,
    banner: { js: `
globalThis.__sesliOkuVideoPage = ${JSON.stringify(videoPage)};
globalThis.__sesliOkuDevLog = entry => fetch(${JSON.stringify(endpoint + '/events')}, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: ${JSON.stringify('Bearer ' + token)} },
  body: JSON.stringify(entry),
}).catch(() => {});
globalThis.__sesliOkuDevLog({ event: 'dev.worker', at: Date.now() });
` },
  });
  manifest.background.service_worker = 'live-dev-background-bundled.js';
  await writeFile(resolve(dev.output, manifest.background.service_worker), worker.outputFiles[0].contents, { mode: 0o600 });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await appendFile(log, JSON.stringify({ event: 'dev.started', at: Date.now() }) + '\n', { mode: 0o600 });
  console.log(`Reading log: ${log}`);

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      await Promise.all([dev.close(), new Promise(resolve => server.close(resolve))]);
      await writes;
    });
  }
} catch (error) {
  server.close();
  await dev?.close();
  throw error;
} finally {
  startupLock?.close();
}
