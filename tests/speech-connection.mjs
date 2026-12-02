import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

globalThis.crypto ??= webcrypto;
const journal = {};
globalThis.chrome = { storage: { local: {
  async get(key) { return { [key]: journal[key] }; },
  async set(value) { Object.assign(journal, value); },
} } };

const sockets = [];
class Socket extends EventTarget {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = 0;
  requests = [];

  constructor() {
    super();
    sockets.push(this);
    queueMicrotask(() => {
      if (this.readyState === Socket.CLOSED) return;
      this.readyState = Socket.OPEN;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(message) {
    if (this.readyState !== Socket.OPEN) throw new Error("Socket closed");
    const requestId = /^X-RequestId:([^\r\n]+)/.exec(message)?.[1];
    if (requestId) this.requests.push(requestId);
  }

  close(code = 1006) {
    this.readyState = Socket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code, wasClean: false }));
  }

  finish(requestId) {
    const headers = new TextEncoder().encode(`X-RequestId:${requestId}\r\nPath:audio\r\n`);
    const audio = Uint8Array.of(headers.length >> 8, headers.length & 255, ...headers, 42);
    this.dispatchEvent(new MessageEvent("message", { data: audio.buffer }));
    this.dispatchEvent(new MessageEvent("message", { data: `X-RequestId:${requestId}\r\nPath:turn.end` }));
  }
}
globalThis.WebSocket = Socket;

async function waitFor(getValue) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = getValue();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Timed out waiting for a speech request");
}

const { tts, videoTts } = await import("../src/tts.js");
let expireRequest;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (handler, ms, ...args) => {
  const timer = realSetTimeout(handler, [1500, 4000].includes(ms) ? 10 : ms, ...args);
  if (ms === 60000 && !expireRequest) expireRequest = () => {
    clearTimeout(timer);
    handler();
  };
  return timer;
};
try {
  const slow = tts.speak("Synthetic slow request");
  const next = tts.speak("Synthetic next request");
  const socket = await waitFor(() => sockets[0]?.requests.length === 2 && sockets[0]);
  const [expired, unaffected] = socket.requests;
  expireRequest();
  assert.equal(socket.readyState, Socket.OPEN, "a timed-out prefetch must leave another active request connected");
  socket.finish(unaffected);
  assert.deepEqual((await next).audio, Uint8Array.of(42));
  const retry = await waitFor(() => socket.requests[2]);
  assert.notEqual(retry, expired, "a retry must use a fresh request ID");
  socket.finish(expired);
  socket.finish(retry);
  assert.deepEqual((await slow).audio, Uint8Array.of(42));

  const interrupted = tts.speak("Synthetic request across a dropped connection");
  await waitFor(() => socket.requests[3]);
  socket.close();
  const recovered = tts.speak("Synthetic request during reconnection");
  const newSocket = await waitFor(() => sockets[1]?.requests.length === 2 && sockets[1]);
  assert.equal(sockets.length, 2, "concurrent requests must share one replacement connection");
  for (const id of newSocket.requests) newSocket.finish(id);
  for (const result of await Promise.all([interrupted, recovered])) {
    assert.deepEqual(result.audio, Uint8Array.of(42));
  }

  const stopped = tts.speak("Synthetic request canceled by stop");
  await waitFor(() => newSocket.requests[2]);
  tts.close();
  await assert.rejects(stopped, { message: "tts.connectionClosed" });

  const jobId = "9c60bd25-20ae-42e5-b679-fbdf54ab92ce";
  const job = { jobId, chunks: 2110, index: 934, isActive: async () => true };
  const now = performance.now.bind(performance);
  let elapsed = 0;
  Object.defineProperty(performance, "now", { configurable: true, value: () => now() + elapsed });
  try {
    const first = videoTts.speak("Synthetic export before rotation", {}, undefined, job);
    const old = await waitFor(() => sockets.at(-1)?.readyState === Socket.OPEN && sockets.at(-1).requests.length && sockets.at(-1));
    elapsed = 9 * 60_000;
    await videoTts.ensureConnected();
    assert.equal(old.readyState, Socket.OPEN, "an older socket must finish its active audio request");
    old.finish(old.requests[0]);
    await first;

    const next = videoTts.speak("Synthetic export after rotation", {}, undefined, job);
    const replacement = await waitFor(() => sockets.at(-1) !== old && sockets.at(-1)?.requests.length && sockets.at(-1));
    assert.equal(old.readyState, Socket.CLOSED, "MP4 replaces the old socket between parts");
    replacement.finish(replacement.requests[0]);
    assert.deepEqual((await next).audio, Uint8Array.of(42));
    assert.equal(journal.diagnosticLog.some(entry => entry.event === "video.speech_failed"), false);
  } finally {
    delete performance.now;
    videoTts.close();
  }

  const firstVideoSocket = sockets.length;
  const video = videoTts.speak("Synthetic private article text", {}, undefined, job);
  for (let attempt = 0; attempt < 2; attempt++) {
    const connection = await waitFor(() => sockets[firstVideoSocket + attempt]?.requests.length && sockets[firstVideoSocket + attempt]);
    connection.dispatchEvent(new Event("error"));
    connection.close();
  }
  const recoveredVideo = await waitFor(() => sockets[firstVideoSocket + 2]?.requests.length && sockets[firstVideoSocket + 2]);
  recoveredVideo.finish(recoveredVideo.requests[0]);
  assert.deepEqual((await video).audio, Uint8Array.of(42), "MP4 recovers after two dropped attempts");
  const videoErrors = journal.diagnosticLog.filter(entry => entry.event === "video.speech_failed");
  assert.deepEqual(videoErrors.map(entry => entry.retryInMs), [350, 1500]);
  for (const [index, entry] of videoErrors.entries()) {
    assert.equal(entry.jobId, jobId);
    assert.equal(entry.index, job.index);
    assert.equal(entry.chunks, job.chunks);
    assert.equal(entry.attempt, index + 1);
    assert.equal(entry.code, 1006);
    assert.equal(entry.cause, "socket_closed");
    assert.equal(entry.wasClean, false);
    assert.equal(entry.receivedAudio, false);
    assert.ok(entry.elapsedMs >= 0);
    assert.ok(entry.socketAgeMs >= 0);
    assert.equal(entry.error, undefined);
  }

  const paused = videoTts.speak("Synthetic paused export", {}, undefined, { ...job, isActive: async () => false });
  await waitFor(() => recoveredVideo.requests[1]);
  const socketsBeforePause = sockets.length;
  recoveredVideo.close();
  await assert.rejects(paused, { name: "AbortError" });
  assert.equal(sockets.length, socketsBeforePause, "a paused MP4 does not reconnect");

  const firstBrokenSocket = sockets.length;
  const broken = videoTts.speak("Synthetic export with repeated network loss", {}, undefined, job);
  const terminal = assert.rejects(broken, { code: 1006, speechCause: "socket_closed" });
  for (let attempt = 0; attempt < 4; attempt++) {
    const connection = await waitFor(() => sockets[firstBrokenSocket + attempt]?.requests.length && sockets[firstBrokenSocket + attempt]);
    connection.close();
  }
  await terminal;
  assert.equal(sockets.length, firstBrokenSocket + 4, "MP4 gives up after the bounded retries");
  assert.equal(journal.diagnosticLog.at(-1).attempt, 4);
  assert.equal(journal.diagnosticLog.at(-1).retryInMs, undefined);

  const rejected = videoTts.speak("Synthetic export rejected by websocket policy", {}, undefined, job);
  const denied = assert.rejects(rejected, { code: 1008 });
  const policySocket = await waitFor(() => sockets.at(-1)?.readyState === Socket.OPEN && sockets.at(-1).requests.length && sockets.at(-1));
  policySocket.close(1008);
  await denied;
  assert.equal(journal.diagnosticLog.at(-1).attempt, 1, "an explicit policy close is terminal");
} finally {
  globalThis.setTimeout = realSetTimeout;
  tts.close();
  videoTts.close();
}
console.log("Speech connection: playback recovery, MP4 rotation, backoff, error metadata and pause checked.");
