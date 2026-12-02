import { record, trace } from "./diagnostics.js";
/**
 * Microsoft Edge Read Aloud WebSocket client.
 *
 * Runs inside the extension's service worker, so the browser sends Edge's own
 * user agent and an extension origin — both required by the service. Audio is
 * returned as MP3 bytes together with word-boundary metadata.
 *
 * Protocol ported from rany2/edge-tts (GPL-3.0). See NOTICE.
 */

import {
  TRUSTED_CLIENT_TOKEN,
  SEC_MS_GEC_VERSION,
  generateSecMsGecV2,
} from "./drm.js";

const i18n = globalThis.SesliOkuI18n;
const t = (key, params, fallback) =>
  i18n ? i18n.t(key, params, fallback) : fallback ?? key;

const BASE = "speech.platform.bing.com/consumer/speech/synthesize/readaloud";
const WSS_URL = `wss://${BASE}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`;
const VOICES_URL = `https://${BASE}/voices/list?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}`;

export const DEFAULT_VOICE = "tr-TR-EmelNeural";
export const DEFAULT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";

const decoder = new TextDecoder();
const VIDEO_RETRY_DELAYS = [350, 1500, 4000];
const VIDEO_CONNECTION_MAX_AGE_MS = 9 * 60_000;
const NON_RETRYABLE_CLOSE_CODES = new Set([1002, 1003, 1007, 1008, 1009, 1010, 1015]);

function speechError(message, cause, event) {
  return Object.assign(new Error(message), { speechCause: cause, code: event?.code, wasClean: event?.wasClean });
}

function randomHex(bytes = 16) {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (b) => b.toString(16).padStart(2, "0")).join("");
}

function escapeXml(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function percent(value) {
  const number = Number(value) || 0;
  return `${number >= 0 ? "+" : ""}${Math.round(number)}%`;
}

function hertz(value) {
  const number = Number(value) || 0;
  return `${number >= 0 ? "+" : ""}${Math.round(number)}Hz`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/** Same format the native Edge client sends in X-Timestamp headers. */
function edgeTimestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return (
    `${DAYS[now.getUTCDay()]} ${MONTHS[now.getUTCMonth()]} ${pad(now.getUTCDate())} ` +
    `${now.getUTCFullYear()} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:` +
    `${pad(now.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`
  );
}

function configMessage() {
  return (
    `X-Timestamp:${edgeTimestamp()}\r\n` +
    `Content-Type:application/json; charset=utf-8\r\n` +
    `Path:speech.config\r\n\r\n` +
    JSON.stringify({
      context: {
        synthesis: {
          audio: {
            metadataoptions: {
              sentenceBoundaryEnabled: "false",
              wordBoundaryEnabled: "true",
            },
            outputFormat: DEFAULT_FORMAT,
          },
        },
      },
    }) +
    "\r\n"
  );
}

function appendMetadata(request, jsonText) {
  if (!jsonText) return;
  try {
    const payload = JSON.parse(jsonText);
    for (const item of payload.Metadata || []) {
      if (item?.Type === "WordBoundary" && item.Data) {
        request.boundaries.push({
          offset: item.Data.Offset,
          duration: item.Data.Duration,
          text: item.Data.text?.Text || "",
        });
      }
    }
  } catch {
    // A malformed metadata frame should not kill the utterance.
  }
}

class EdgeTtsClient {
  constructor(video = false) {
    this.video = video;
    this.ws = null;
    this.connectedAt = 0;
    this.pending = new Map();
    this.connecting = null;
    this.generation = 0;
    this.voice = DEFAULT_VOICE;
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  async ensureConnected(traceId) {
    if (this.connected) {
      // Long MP4 jobs have seen the service drop a connection around ten minutes.
      // Only rotate between requests so a part already being synthesized can finish.
      if (!this.video || this.pending.size || performance.now() - this.connectedAt < VIDEO_CONNECTION_MAX_AGE_MS) return;
    }
    if (this.connecting) return this.connecting;

    if (this.ws) this.disconnect(this.ws, t("tts.disconnected"));
    const generation = this.generation;
    const connecting = this.connecting = (async () => {
      const token = await generateSecMsGecV2();
      if (generation !== this.generation) throw new Error(t("tts.connectionClosed"));
      const url =
        `${WSS_URL}&Sec-MS-GEC=${token}` +
        `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}` +
        `&ConnectionId=${randomHex()}`;

      trace("speech.connecting", { requestId: traceId });
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          try {
            socket.close();
          } catch {}
          reject(speechError(t("tts.connectTimeout"), "connect_timeout"));
        }, 15000);

        const cleanup = () => {
          clearTimeout(timer);
          socket.removeEventListener("open", onOpen);
          socket.removeEventListener("error", onError);
          socket.removeEventListener("close", onClose);
        };
        const onOpen = () => {
          cleanup();
          resolve();
        };
        const onError = () => {
          // A failed WebSocket handshake emits error before close. Keep the
          // close listener for video so the request retains its close code.
          if (this.video) return;
          cleanup();
          reject(speechError(t("tts.rejected"), "handshake_error"));
        };
        const onClose = (event) => {
          cleanup();
          reject(speechError(t("tts.closedWithCode", { code: event.code || "?" }), "handshake_closed", event));
        };

        socket.addEventListener("open", onOpen);
        socket.addEventListener("error", onError);
        socket.addEventListener("close", onClose);
      });

      if (generation !== this.generation) {
        socket.close();
        throw new Error(t("tts.connectionClosed"));
      }

      socket.addEventListener("message", (event) => {
        if (this.ws === socket) this.onMessage(event);
      });
      socket.addEventListener("close", (event) => {
        if (this.ws === socket) {
          if (!this.video) record("speech.socket_closed", { code: event.code });
          trace("speech.socket_closed", { code: event.code });
          this.disconnect(socket, speechError(t("tts.disconnected"), "socket_closed", event));
        }
      });
      socket.addEventListener("error", () => {
        if (this.ws === socket && !this.video) {
          record("speech.socket_error");
          this.disconnect(socket, speechError(t("tts.disconnected"), "socket_error"));
        }
      });

      this.ws = socket;
      this.connectedAt = performance.now();
      if (!this.video) record("speech.connected");
      trace("speech.connected", { requestId: traceId });
      try {
        socket.send(configMessage());
      } catch {
        const error = speechError(t("tts.disconnected"), "config_send_failed");
        this.disconnect(socket, error);
        throw error;
      }
    })();

    try {
      await connecting;
    } catch (error) {
      trace("speech.connect_failed", { requestId: traceId });
      throw error;
    } finally {
      if (this.connecting === connecting) this.connecting = null;
    }
  }

  rejectPending(error) {
    for (const [, request] of this.pending) {
      request.reject(error);
    }
    this.pending.clear();
  }

  disconnect(socket, error) {
    this.ws = null;
    this.rejectPending(typeof error === "string" ? new Error(error) : error);
    if (socket.readyState !== WebSocket.CLOSED) socket.close();
  }

  onMessage(event) {
    const isText = typeof event.data === "string";
    let head;
    let body = null;

    if (isText) {
      head = event.data;
    } else {
      const buffer = new Uint8Array(event.data);
      // Binary frames start with a two-byte big-endian header length.
      const headerLength = (buffer[0] << 8) | buffer[1];
      if (headerLength <= 0 || 2 + headerLength > buffer.length) return;
      head = decoder.decode(buffer.subarray(2, 2 + headerLength));
      body = buffer.subarray(2 + headerLength);
    }

    const requestId = /X-RequestId:([^\r\n]+)/.exec(head)?.[1];
    if (!requestId) return;
    const request = this.pending.get(requestId);
    if (!request) return;

    if (head.includes("Path:turn.start")) {
      trace("speech.turn_started", { requestId: request.traceId, attempt: request.attempt });
      request.audio = [];
      request.boundaries = [];
      return;
    }

    if (head.includes("Path:turn.end")) {
      this.pending.delete(requestId);
      const total = request.audio.reduce((sum, part) => sum + part.length, 0);
      trace("speech.turn_ended", { requestId: request.traceId, attempt: request.attempt,
        bytes: total, boundaries: request.boundaries.length });
      if (this.video && total === 0) {
        request.reject(speechError(t("errors.audio"), "empty_audio"));
        return;
      }
      const audio = new Uint8Array(total);
      let offset = 0;
      for (const part of request.audio) {
        audio.set(part, offset);
        offset += part.length;
      }
      request.resolve({ audio, boundaries: request.boundaries });
      return;
    }

    if (head.includes("Path:audio.metadata")) {
      if (isText) {
        const separator = head.indexOf("\r\n\r\n");
        if (separator >= 0) appendMetadata(request, head.slice(separator + 4));
      } else if (body) {
        appendMetadata(request, decoder.decode(body));
      }
      return;
    }

    if (isText) return;

    if (head.includes("Path:audio") && body?.length) {
      if (!request.audio.length) {
        trace("speech.first_audio", { requestId: request.traceId, attempt: request.attempt, bytes: body.length });
      }
      request.audio.push(body);
    }
  }

  async speak(text, options = {}, traceId, videoJob) {
    const voice = options.voice || DEFAULT_VOICE;
    const rate = percent(options.rate);
    const pitch = hertz(options.pitch);
    const volume = percent(options.volume);

    const ssml =
      `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ` +
      `xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${voice.slice(0, 5)}">` +
      `<voice name="${voice}">` +
      `<prosody pitch="${pitch}" rate="${rate}" volume="${volume}">` +
      escapeXml(text) +
      `</prosody></voice></speak>`;

    const generation = this.generation;
    let lastError;
    const delays = this.video ? VIDEO_RETRY_DELAYS : [350];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      if (attempt > 0 && videoJob && !await videoJob.isActive()) {
        throw new DOMException(t("library.export.canceled"), "AbortError");
      }
      const started = Date.now();
      let request;
      let connectedAt;
      try {
        if (generation !== this.generation) throw new Error(t("tts.connectionClosed"));
        await this.ensureConnected(traceId);
        if (generation !== this.generation) throw new Error(t("tts.connectionClosed"));

        const socket = this.ws;
        if (!socket || socket.readyState !== WebSocket.OPEN) {
          throw speechError(t("tts.disconnected"), "socket_unavailable");
        }
        connectedAt = this.connectedAt;
        const requestId = randomHex();
        const message =
          `X-RequestId:${requestId}\r\n` +
          `Content-Type:application/ssml+xml\r\n` +
          `X-Timestamp:${edgeTimestamp()}Z\r\n` +
          `Path:ssml\r\n\r\n${ssml}`;

        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pending.delete(requestId);
            reject(speechError(t("tts.timeout"), "response_timeout"));
            if (this.ws === socket && !this.pending.size) {
              this.disconnect(socket, t("tts.disconnected"));
            }
          }, 60000);

          request = {
            resolve: (value) => {
              clearTimeout(timer);
              resolve(value);
            },
            reject: (error) => {
              clearTimeout(timer);
              reject(error);
            },
            audio: [],
            boundaries: [],
            traceId,
            attempt: attempt + 1,
          };
          this.pending.set(requestId, request);

          try {
            socket.send(message);
            trace("speech.sent", { requestId: traceId, attempt: attempt + 1 });
          } catch {
            clearTimeout(timer);
            this.pending.delete(requestId);
            reject(speechError(t("tts.disconnected"), "request_send_failed"));
          }
        });
      } catch (error) {
        if (generation !== this.generation) throw new Error(t("tts.connectionClosed"));
        const retryable = !this.video || (error.speechCause && !NON_RETRYABLE_CLOSE_CODES.has(error.code));
        const retryInMs = retryable ? delays[attempt] : undefined;
        if (this.video) {
          await record("video.speech_failed", {
            jobId: videoJob?.jobId, index: videoJob?.index, chunks: videoJob?.chunks,
            attempt: attempt + 1, retryInMs, elapsedMs: Date.now() - started,
            socketAgeMs: connectedAt === undefined ? undefined : Math.round(performance.now() - connectedAt),
            phase: request ? "speech_response" : "speech_connect", cause: error.speechCause,
            errorName: error.name, code: error.code, wasClean: error.wasClean,
            receivedAudio: Boolean(request?.audio.some(frame => frame.length)), online: globalThis.navigator?.onLine,
          });
        } else {
          record("speech.request_failed", { attempt: attempt + 1, error });
        }
        trace("speech.request_failed", { requestId: traceId, attempt: attempt + 1 });
        lastError = error;
        // A failed request must not close a socket another request is using.
        if (retryInMs === undefined) break;
        await new Promise(resolve => setTimeout(resolve, retryInMs));
      }
    }
    throw Object.assign(lastError, { retryableSpeech: true });
  }

  close() {
    this.generation++;
    this.connecting = null;
    if (this.ws) this.disconnect(this.ws, t("tts.connectionClosed"));
  }
}

export const tts = new EdgeTtsClient();
// Video synthesis can fail or reconnect while the live player is prefetching.
export const videoTts = new EdgeTtsClient(true);
export async function listVoices() {
  const response = await fetch(VOICES_URL, { cache: "no-store" });
  if (!response.ok) throw new Error(t("tts.voicesFailed", { status: response.status }));
  const voices = await response.json();
  if (!Array.isArray(voices)) throw new Error(t("tts.voicesInvalid"));
  return voices;
}
