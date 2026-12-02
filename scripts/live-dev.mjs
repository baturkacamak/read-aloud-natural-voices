import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { startLiveDev } from '../../shared-browser-extension-toolkit/scripts/live-dev/server.mjs';

const project = process.cwd();
const config = JSON.parse(await readFile(resolve(project, 'extension-live-dev.json'), 'utf8'));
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

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const endpoint = `http://127.0.0.1:${server.address().port}`;
let dev;
try {
  dev = await startLiveDev(config, project);
  const manifestPath = resolve(dev.output, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.host_permissions.push(`${endpoint}/*`);
  const workerPath = resolve(dev.output, manifest.background.service_worker);
  const worker = await readFile(workerPath, 'utf8');
  await writeFile(resolve(dev.output, 'live-dev-reading-log.js'), `
globalThis.__sesliOkuDevLog = entry => fetch(${JSON.stringify(endpoint + '/events')}, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: ${JSON.stringify('Bearer ' + token)} },
  body: JSON.stringify(entry),
}).catch(() => {});
globalThis.__sesliOkuDevLog({ event: 'dev.worker', at: Date.now() });
`, { mode: 0o600 });
  await writeFile(workerPath, 'import "./live-dev-reading-log.js";\n' + worker);
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await appendFile(log, JSON.stringify({ event: 'dev.started', at: Date.now() }) + '\n', { mode: 0o600 });
  console.log(`Reading log: ${log}`);
} catch (error) {
  server.close();
  await dev?.close();
  throw error;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await Promise.all([dev.close(), new Promise(resolve => server.close(resolve))]);
    await writes;
  });
}
