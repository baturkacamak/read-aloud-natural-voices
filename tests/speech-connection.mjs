import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

globalThis.crypto ??= webcrypto;
globalThis.chrome = { storage: { local: { async get() { return {}; }, async set() {} } } };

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

  close() {
    this.readyState = Socket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code: 1006 }));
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

const { tts } = await import("../src/tts.js");
let expireRequest;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (handler, ms, ...args) => {
  const timer = realSetTimeout(handler, ms, ...args);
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
} finally {
  globalThis.setTimeout = realSetTimeout;
  tts.close();
}
console.log("Speech connection: concurrent timeout, fresh retry IDs, reconnect and explicit stop checked.");
