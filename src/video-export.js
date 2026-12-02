import {
  AudioBufferSource, BlobSource, BufferTarget, CanvasSource, EncodedAudioPacketSource,
  EncodedPacketSink, EncodedVideoPacketSource, Input, MP4, Mp4OutputFormat, Output, StreamTarget,
  canEncodeAudio, canEncodeVideo, registerAacEncoder,
} from "./vendor/video/codecs.mjs";
import {
  completeVideoJob, getVideoJob, readVideoAudio, readVideoPrefix, readVideoSection, saveVideoAudio,
  saveVideoSection, setVideoJobStatus,
} from "./video-job-store.js";
import { createCaptionRenderer, normalizeCaptionTransition } from "./video-caption.js";

const WIDTH = 720;
const HEIGHT = 1280;
const FRAME_RATE = 15;
const SAMPLE_RATE = 48000;
const VIDEO = { codec: "avc", bitrate: 800_000 };
const AUDIO = { codec: "aac", bitrate: 88_000 };
const ACCENT = "#ffcb91";
const CAPTION_FONT = '52px Georgia, "Noto Serif", serif';
const CAPTION_WIDTH = WIDTH - 116;
const LINES_PER_PAGE = 6;

let codecSupport;
function supportsMp4() {
  codecSupport ??= (async () => {
    if (!await canEncodeVideo(VIDEO.codec, { ...VIDEO, width: WIDTH, height: HEIGHT })) return "avc_unavailable";
    const audio = { ...AUDIO, sampleRate: SAMPLE_RATE, numberOfChannels: 1 };
    if (!await canEncodeAudio(AUDIO.codec, audio)) {
      globalThis[Symbol.for("@mediabunny/aac-encoder:workerUrl")] =
        new URL("./vendor/video/aac-worker.js", import.meta.url).href;
      registerAacEncoder();
    }
    return await canEncodeAudio(AUDIO.codec, audio) ? null : "aac_unavailable";
  })().catch(error => {
    codecSupport = undefined;
    throw error;
  });
  return codecSupport;
}

function clock(seconds) {
  const whole = Math.floor(seconds + 1e-6);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function textDirection(text) {
  return /^[^\p{L}]*(?:\p{Script=Arabic}|\p{Script=Hebrew})/u.test(text) ? "rtl" : "ltr";
}

function artwork(title) {
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext("2d", { alpha: false });
  ctx.fillStyle = "#091920";
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  const glow = ctx.createRadialGradient(360, 240, 15, 360, 240, 670);
  glow.addColorStop(0, "#204b50");
  glow.addColorStop(1, "#204b5000");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.direction = textDirection(title);
  ctx.font = "500 24px system-ui, sans-serif";
  ctx.fillStyle = "#b4cfd0";
  const graphemes = [...new Intl.Segmenter().segment(title)].map(item => item.segment);
  if (ctx.measureText(title).width > CAPTION_WIDTH) {
    while (ctx.measureText(graphemes.join("") + "…").width > CAPTION_WIDTH) graphemes.pop();
    title = graphemes.join("") + "…";
  }
  ctx.fillText(title, 360, 131);

  ctx.strokeStyle = "#4a6b6d";
  for (const radius of [73, 99, 125]) {
    ctx.beginPath();
    ctx.arc(360, 320, radius, 0, 2 * Math.PI);
    ctx.stroke();
  }
  const sunlight = ctx.createLinearGradient(0, 274, 0, 320);
  sunlight.addColorStop(0, "#ffe7b9");
  sunlight.addColorStop(1, "#ffbd75");
  ctx.fillStyle = sunlight;
  ctx.beginPath();
  ctx.arc(360, 320, 46, Math.PI, 0);
  ctx.fill();
  ctx.lineWidth = 2;
  for (const [y, halfWidth, color] of [
    [320, 133, "#a79173"], [334, 99, "#b49273"],
    [350, 73, "#9e7a60"], [369, 45, "#806552"],
  ]) {
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(360 - halfWidth, y);
    ctx.lineTo(360 + halfWidth, y);
    ctx.stroke();
  }
  ctx.fillStyle = ACCENT;
  ctx.fillRect(333, 469, 54, 3);
  return canvas;
}

function wrapCaption(ctx, text, wordSegmenter, graphemeSegmenter) {
  const lines = [];
  let line = "";
  let offset = 0;
  function add(value, index) {
    if (line && ctx.measureText(line + value).width > CAPTION_WIDTH) {
      lines.push({ text: line.trimEnd(), offset });
      line = "";
    }
    if (!line) {
      value = value.trimStart();
      if (!value) return;
      offset = index;
    }
    line += value;
  }
  for (const { segment, index } of wordSegmenter.segment(text)) {
    if (ctx.measureText(segment).width <= CAPTION_WIDTH) add(segment, index);
    else for (const part of graphemeSegmenter.segment(segment)) add(part.segment, index + part.index);
  }
  if (line.trim()) lines.push({ text: line.trimEnd(), offset });
  return lines;
}

function captionCues(ctx, text, boundaries, offsets, duration, rate, locale) {
  const sentences = new Intl.Segmenter(locale, { granularity: "sentence" });
  const words = new Intl.Segmenter(locale, { granularity: "word" });
  const graphemes = new Intl.Segmenter(locale, { granularity: "grapheme" });
  const anchors = [];
  for (const [index, boundary] of boundaries.entries()) {
    const start = offsets[index]?.start;
    const time = boundary.offset / (1e7 * rate);
    if (!Number.isFinite(start) || start < 0 || start >= text.length ||
        !Number.isFinite(time) || time < 0 || time >= duration) continue;
    const previous = anchors.at(-1);
    if (!previous || (start > previous.start && time >= previous.time)) anchors.push({ start, time });
  }
  // Estimate timing between known word offsets when the speech service omits
  // a boundary. With no metadata this distributes text over the decoded audio.
  anchors.unshift({ start: 0, time: 0 });
  anchors.push({ start: text.length, time: duration });
  const cues = [];
  let nextAnchor = 1;
  ctx.font = CAPTION_FONT;
  for (const sentence of sentences.segment(text)) {
    const lines = wrapCaption(ctx, sentence.segment, words, graphemes);
    for (let index = 0; index < lines.length; index += LINES_PER_PAGE) {
      const start = sentence.index + lines[index].offset;
      while (nextAnchor < anchors.length - 1 && anchors[nextAnchor].start < start) nextAnchor++;
      const left = anchors[nextAnchor - 1];
      const right = anchors[nextAnchor];
      const fraction = (start - left.start) / Math.max(1, right.start - left.start);
      const time = index === 0 && !cues.length ? 0 : left.time + fraction * (right.time - left.time);
      cues.push({ time, lines: lines.slice(index, index + LINES_PER_PAGE).map(line => line.text) });
    }
  }
  return cues;
}

function waveform(buffer) {
  const windowSize = Math.round(buffer.sampleRate / 50);
  const levels = new Float32Array(Math.ceil(buffer.length / windowSize));
  const pcm = buffer.getChannelData(0);
  for (let index = 0; index < pcm.length; index++) {
    levels[Math.floor(index / windowSize)] += pcm[index] ** 2 / windowSize;
  }
  return time => Math.sqrt(levels[Math.round(time * 50)] || 0);
}

function drawFrame(ctx, background, drawCaption, level, time, elapsed, progress) {
  ctx.drawImage(background, 0, 0);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = CAPTION_FONT;
  ctx.fillStyle = "#fff5e3";
  drawCaption();

  for (let index = -18; index <= 18; index++) {
    const volume = Math.sqrt(level(time + index * 0.035) * 2.1);
    const height = 4 + 56 * Math.min(1, volume) * (0.3 + 0.7 * Math.cos(index * Math.PI / 38));
    ctx.fillStyle = Math.abs(index) < 6 ? ACCENT : "#6d9697";
    ctx.fillRect(358 + index * 9, 1000 - height / 2, 4, height);
  }

  ctx.fillStyle = "#39575c";
  ctx.fillRect(70, 1112, 580, 4);
  ctx.fillStyle = ACCENT;
  ctx.fillRect(70, 1112, 580 * progress, 4);
  ctx.fillStyle = "#b4cfd0";
  ctx.font = "500 22px system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.direction = "ltr";
  ctx.fillText(clock(elapsed), 70, 1152);
}

function download(file, filename, release) {
  const url = URL.createObjectURL(new Blob([file], { type: "video/mp4" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => { URL.revokeObjectURL(url); release?.(); }, 60_000);
}

async function encodeSection({ title, rate, total, elapsed: sectionStart, caption, captionTransition }, signal, state) {
  signal.throwIfAborted();
  const animated = normalizeCaptionTransition(captionTransition) !== "none";
  const frameRate = animated ? 30 : FRAME_RATE;

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext("2d", { alpha: false });
  const background = artwork(title.slice(0, 250));
  const context = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const video = new CanvasSource(canvas, VIDEO);
  const audio = new AudioBufferSource(AUDIO);
  output.addVideoTrack(video);
  output.addAudioTrack(audio);
  const cancel = () => { void output.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await output.start();
  } catch (error) {
    signal.removeEventListener("abort", cancel);
    cancel();
    throw error;
  }
  let elapsed = 0;

  return {
    cancel() {
      signal.removeEventListener("abort", cancel);
      cancel();
    },
    async append({ text, audio: encoded, boundaries, offsets, locale, completed }) {
      state.phase = "decode_audio";
      const source = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
      const decoded = await context.decodeAudioData(source.buffer);
      state.phase = "process_audio";
      const buffer = await globalThis.SesliOkuAudioExport.playbackBuffer(context, decoded, rate, () => signal.aborted);
      signal.throwIfAborted();
      state.phase = "prepare_captions";
      const { duration } = buffer;
      const cues = captionCues(ctx, text, boundaries, offsets, duration, rate, locale);
      const renderCaption = createCaptionRenderer(captionTransition, locale, textDirection);
      const level = waveform(buffer);
      let cue = 0;
      // Use the audio clock as the timeline, including the last partial frame.
      state.phase = "encode_audio";
      await audio.add(buffer);
      state.phase = "encode_video";
      for (let frame = 0; frame / frameRate < duration; frame++) {
        signal.throwIfAborted();
        const time = frame / frameRate;
        const end = Math.min(duration, (frame + 1) / frameRate);
        while (cues[cue + 1]?.time <= time) cue++;
        const current = cues[cue];
        const previous = cue ? cues[cue - 1].lines : caption;
        const drawCaption = () => renderCaption(ctx, current?.lines || [], previous,
          time - (current?.time ?? 0), (cues[cue + 1]?.time ?? duration) - (current?.time ?? 0));
        drawFrame(ctx, background, drawCaption, level, time, sectionStart + elapsed + time, (completed + end / duration) / total);
        await video.add(elapsed + time, end - time);
      }
      if (animated) caption = cues[cue]?.lines;
      elapsed += duration;
    },
    async finish() {
      state.phase = "finalize_section";
      await output.finalize();
      signal.removeEventListener("abort", cancel);
      signal.throwIfAborted();
      return { blob: new Blob([target.buffer], { type: "video/mp4" }), duration: elapsed, caption };
    },
  };
}

async function videoDirectory() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle("video-exports", { create: true });
}

async function writeVideo(job, signal, state, { filename = job.id + ".mp4", sections } = {}) {
  state.phase = "open_output";
  const directory = await videoDirectory();
  const file = await directory.getFileHandle(filename, { create: true });
  const stream = await file.createWritable();
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: false }),
    target: new StreamTarget(stream, { chunked: true }),
  });
  const video = new EncodedVideoPacketSource(VIDEO.codec);
  const audio = new EncodedAudioPacketSource(AUDIO.codec);
  output.addVideoTrack(video);
  output.addAudioTrack(audio);
  const abort = () => { void output.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    await output.start();
    let elapsed = 0;
    for (let index = 0, sectionIndex = 0; index < job.total; sectionIndex++) {
      state.index = index;
      state.phase = "read_checkpoint";
      const section = sections ? sections[sectionIndex] : await readVideoSection(index);
      signal.throwIfAborted();
      if (!section) throw Object.assign(new Error("Missing video checkpoint."), { causeCode: "missing_checkpoint" });
      state.phase = "mux_checkpoint";
      const input = new Input({ formats: [MP4], source: new BlobSource(section.blob) });
      try {
        const videoTrack = await input.getPrimaryVideoTrack();
        const audioTrack = await input.getPrimaryAudioTrack();
        if (!videoTrack || !audioTrack) throw Object.assign(new Error("A video checkpoint has a missing track."), { causeCode: "missing_track" });
        async function copyTrack(track, source) {
          const decoderConfig = await track.getDecoderConfig();
          let metadata = { decoderConfig };
          const first = await track.getFirstTimestamp();
          for await (const packet of new EncodedPacketSink(track).packets()) {
            signal.throwIfAborted();
            const time = Math.max(0, packet.timestamp - first);
            const duration = Math.min(packet.duration, section.duration - time);
            if (duration <= 0) continue;
            await source.add(packet.clone({ timestamp: elapsed + time, duration }), metadata);
            metadata = undefined;
          }
        }
        await Promise.all([copyTrack(videoTrack, video), copyTrack(audioTrack, audio)]);
      } finally {
        input.dispose();
      }
      index = section.end;
      elapsed += section.duration;
    }
    state.index = job.total;
    state.phase = "finalize_file";
    await output.finalize();
    signal.throwIfAborted();
    return file;
  } catch (error) {
    await output.cancel().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function background(type, data) {
  const response = await chrome.runtime.sendMessage({ target: "background", type, ...data }).catch(error => {
    throw Object.assign(error, { causeCode: "worker_unreachable" });
  });
  if (!response?.ok) {
    throw Object.assign(new Error(response?.error || "Video export background is unavailable."), {
      name: response?.errorName || "Error", causeCode: response ? "worker_rejected" : "worker_unreachable",
    });
  }
  return response;
}

function reportFailure(state, error) {
  return background("VIDEO_EXPORT_DIAGNOSTIC", {
    ...state, phase: error?.exportPhase || state.phase, errorName: error?.name, cause: error?.causeCode,
  }).catch(() => {});
}

const pendingAudio = new Map();
function audioForPart(job, index) {
  const key = job.id + ":" + index;
  if (pendingAudio.has(key)) return pendingAudio.get(key);
  const request = (async () => {
    let exportPhase = "read_audio_checkpoint";
    try {
      const cached = await readVideoAudio(index);
      if (cached) return cached;
      exportPhase = "fetch_audio";
      const { part } = await background("VIDEO_EXPORT_AUDIO", { id: job.id, index });
      exportPhase = "save_audio_checkpoint";
      if (!await saveVideoAudio(job.id, index, part)) throw new DOMException("Canceled", "AbortError");
      return part;
    } catch (error) {
      throw Object.assign(error, { exportPhase });
    }
  })();
  pendingAudio.set(key, request);
  const clear = () => pendingAudio.delete(key);
  request.then(clear, clear);
  return request;
}

async function waitForAudio(request, signal) {
  signal.throwIfAborted();
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([request, stopped]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function runVideo(job, signal, state) {
  state.phase = "check_codecs";
  const missingCodec = await supportsMp4();
  if (missingCodec) {
    throw Object.assign(new Error((await background("VIDEO_EXPORT_ERROR", {})).message), {
      name: "NotSupportedError", causeCode: missingCodec,
    });
  }
  let { completed: index, elapsed, caption } = job;
  state.phase = "publish_progress";
  await background("VIDEO_EXPORT_PROGRESS", { id: job.id, completed: index });
  let pending;
  while (index < job.total) {
    signal.throwIfAborted();
    await background("VIDEO_EXPORT_PROGRESS", { id: job.id, completed: index, phase: "audio", waitingSince: Date.now() });
    state.phase = "fetch_audio";
    const part = await waitForAudio(pending || audioForPart(job, index), signal);
    signal.throwIfAborted();
    // Prefetch speech while this part is encoded. Only finished parts become
    // checkpoints, so a paused or partial export can always use whole clips.
    pending = index + 1 < job.total ? audioForPart(job, index + 1) : null;
    state.phase = "start_section";
    const section = await encodeSection({ ...job, elapsed, caption }, signal, state);
    try {
      state.phase = "publish_progress";
      await background("VIDEO_EXPORT_PROGRESS", { id: job.id, completed: index, phase: "video" });
      await section.append({ text: job.chunks[index].text, completed: index, ...part });
      const finished = await section.finish();
      const { blob, duration } = finished;
      state.phase = "save_checkpoint";
      if (!await saveVideoSection(job.id, index, index + 1, duration, blob, finished.caption)) return;
      index++;
      state.index = index;
      caption = finished.caption;
      elapsed += duration;
      state.phase = "publish_progress";
      await background("VIDEO_EXPORT_PROGRESS", { id: job.id, completed: index });
    } catch (error) {
      section.cancel();
      throw error;
    }
  }

  const file = await writeVideo(job, signal, state);
  state.phase = "read_finished_file";
  const finished = await file.getFile();
  state.phase = "complete_job";
  if (!await completeVideoJob(job.id)) return;
  try {
    download(finished, job.filename);
  } catch (error) {
    await reportFailure({ ...state, phase: "auto_download" }, error);
  }
  state.phase = "publish_completion";
  await background("VIDEO_EXPORT_PROGRESS", { id: job.id, completed: job.total, status: "done" });
}

let checkedPartials = false;
async function downloadVideoPrefix(job, filename, state) {
  state.phase = "read_partial_checkpoints";
  const snapshot = await readVideoPrefix(job.id);
  if (!snapshot) {
    const current = await getVideoJob();
    if (current?.id === job.id && current.status === "done") {
      state.phase = "download_finished";
      const file = await (await videoDirectory()).getFileHandle(job.id + ".mp4");
      download(await file.getFile(), filename);
    }
    return;
  }
  const directory = await videoDirectory();
  // A browser shutdown can interrupt the cleanup timer for a previous file.
  if (!checkedPartials) {
    checkedPartials = true;
    const expiresBefore = Date.now() - 300_000;
    for await (const name of directory.keys()) {
      const timestamp = /^partial-(\d+)-/.exec(name)?.[1];
      if (timestamp && Number(timestamp) < expiresBefore) await directory.removeEntry(name).catch(() => {});
    }
  }
  const temporary = `partial-${Date.now()}-${crypto.randomUUID()}.mp4`;
  const release = () => directory.removeEntry(temporary).catch(() => {});
  try {
    const file = await writeVideo({ ...snapshot.job, total: snapshot.job.completed }, new AbortController().signal, state,
      { filename: temporary, sections: snapshot.sections });
    state.phase = "download_partial";
    download(await file.getFile(), filename, release);
  } catch (error) {
    await release();
    throw error;
  }
}

let active;
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== "video-export" || sender.id !== chrome.runtime.id || sender.tab) return false;
  const state = { id: message.id, phase: "read_job" };
  const handle = async () => {
    if (message.type === "discard") {
      state.phase = "discard_output";
      const directory = await videoDirectory();
      await directory.removeEntry(message.id + ".mp4").catch(() => {});
      return;
    }
    if (message.type === "cancel") {
      if (active?.id === message.id) {
        const operation = active;
        operation.controller.abort();
        await operation.task;
      }
      return;
    }
    const job = await getVideoJob();
    if (job?.id !== message.id) return;
    state.index = job.completed;
    state.chunks = job.total;
    if (message.type === "download" && job.status === "done") {
      state.phase = "download_finished";
      const file = await (await videoDirectory()).getFileHandle(job.id + ".mp4");
      download(await file.getFile(), job.filename);
    }
    if (message.type === "partial") await downloadVideoPrefix(job, message.filename, state);
    if (message.type !== "run" || job.status !== "working" || active?.id === job.id) return;
    active?.controller.abort();
    const operation = { id: job.id, controller: new AbortController() };
    active = operation;
    operation.task = runVideo(job, operation.controller.signal, state).catch(async error => {
      if (operation.controller.signal.aborted) return;
      operation.controller.abort();
      const report = reportFailure(state, error);
      let phase = "save_failure_status";
      try {
        const saved = await setVideoJobStatus(job.id, "working", "error", error.message);
        if (active === operation) active = null;
        if (saved) {
          phase = "publish_failure_status";
          await background("VIDEO_EXPORT_PROGRESS", { id: job.id, status: "error", error: error.message });
        }
      } catch (statusError) {
        await reportFailure({ ...state, phase }, statusError);
      } finally {
        await report;
      }
    }).finally(() => {
      if (active === operation) active = null;
    });
  };
  handle().then(() => respond({ ok: true }), async error => {
    await reportFailure(state, error);
    respond({ ok: false, error: error.message, errorName: error.name });
  });
  return true;
});
