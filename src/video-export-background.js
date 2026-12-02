import { getVideoJob, replaceVideoJob, setVideoJobStatus } from "./video-job-store.js";
import { normalizeCaptionTransition } from "./video-caption.js";
import { record } from "./diagnostics.js";

export const VIDEO_EXPORT_PAGE = globalThis.__sesliOkuVideoPage || "src/video-export.html";
const ALARM = "sesli-oku-video-export";

export async function speechCacheId(key) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(key)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function createVideoConnection(t) {
  let opening;

  function availability() {
    if (!chrome.runtime.getManifest().permissions?.includes("offscreen")) return "reload";
    return chrome.offscreen && chrome.runtime.getContexts ? "available" : "unsupported";
  }

  function ensureOpen() {
    opening ??= (async () => {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [chrome.runtime.getURL(VIDEO_EXPORT_PAGE)],
      });
      if (!contexts.length) await chrome.offscreen.createDocument({
        url: VIDEO_EXPORT_PAGE, reasons: ["BLOBS", "WORKERS"],
        justification: "Encode and save captioned MP4 locally while the source tab is closed.",
      });
    })().finally(() => { opening = null; });
    return opening;
  }

  async function send(type, id, filename) {
    const support = availability();
    if (support !== "available") {
      throw Object.assign(new Error(t("errors.videoUnavailable")), { causeCode: support === "reload" ? "offscreen_permission_missing" : "offscreen_unsupported" });
    }
    for (const wait of [0, 50, 150, 350, 700]) {
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      await ensureOpen();
      let response;
      try {
        response = await chrome.runtime.sendMessage({ target: "video-export", type, id, filename });
      } catch (error) {
        // The document can exist before its module has registered a listener.
        if (/Receiving end does not exist/i.test(error?.message)) continue;
        throw error;
      }
      if (response?.ok) return;
      if (response?.error) throw Object.assign(new Error(response.error), { name: response.errorName || "Error", causeCode: "encoder_rejected" });
    }
    throw Object.assign(new Error(t("errors.videoUnavailable")), { causeCode: "encoder_unreachable" });
  }

  return { availability, send };
}

export function createVideoExports({ library, vault, getVoices, synthesize, t }) {
  const { availability, send } = createVideoConnection(t);
  let transitions = Promise.resolve();

  function transition(action) {
    const result = transitions.then(action);
    transitions = result.catch(() => {});
    return result;
  }

  function reportFailure(job, phase, error) {
    return record("video.export_failed", {
      jobId: job?.id, index: job?.completed, chunks: job?.total, phase,
      errorName: error?.name, cause: error?.causeCode,
    });
  }

  function publish(job, { status = job.status, completed = job.completed, error = job.error, phase, waitingSince } = {}, begin = false, from) {
    const percent = status === "done" ? 100 : Math.min(99, Math.floor(completed / job.total * 100));
    return library.mutate({
      type: "export", jobId: job.id, begin, from,
      value: {
        background: true, jobId: job.id, kind: "mp4", filename: job.filename,
        status, completed, total: job.total, percent, error, phase, waitingSince,
      },
    });
  }

  async function run(job) {
    let phase = "schedule_recovery";
    try {
      await chrome.alarms.create(ALARM, { periodInMinutes: 1 });
      phase = "start_encoder";
      await send("run", job.id);
    } catch (error) {
      await reportFailure(job, phase, error);
      if (await setVideoJobStatus(job.id, "working", "error", error.message)) {
        await publish(job, { status: "error", error: error.message });
      }
      await chrome.alarms.clear(ALARM);
    }
  }

  async function begin(value, sender) {
    if (!Array.isArray(value.chunks) || !value.chunks.length) throw new Error(t("experience.exportEmpty"));
    const title = String(value.title || "read-aloud").slice(0, 250);
    const settings = globalThis.SesliOkuSettings.normalize(value.settings);
    const fixtureUrl = new URL(sender.url || "about:blank");
    const isFixture = fixtureUrl.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(fixtureUrl.hostname) && fixtureUrl.searchParams.has("sesliOkuTest");
    const job = {
      id: crypto.randomUUID(), title, filename: title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120) + ".mp4",
      status: "working", completed: 0, elapsed: 0, total: value.chunks.length, rate: settings.playbackRate || 1,
      chunks: value.chunks, offlineBook: value.offlineBook, settings,
      captionTransition: normalizeCaptionTransition(value.captionTransition),
      fixture: isFixture ? value.fixture : undefined,
    };
    let phase = "publish_new_job";
    try {
      await publish(job, {}, true);
      phase = "initialize_job";
      const previous = await getVideoJob();
      await replaceVideoJob(job);
      if (previous) await send("discard", previous.id).catch(error => reportFailure(previous, "discard_output", error));
      await run(job);
    } catch (error) {
      await reportFailure(job, phase, error);
      if (phase === "initialize_job") await publish(job, { status: "error", error: error.message });
      throw error;
    }
  }

  async function audio(id, index) {
    const job = await getVideoJob();
    if (!job || job.id !== id || !["working", "paused"].includes(job.status)) throw new Error(t("library.export.canceled"));
    const chunk = job.chunks[index];
    const { text } = chunk;
    let { voice } = job.settings;
    const locale = () => voice?.split("-").slice(0, 2).join("-");
    if (job.offlineBook) {
      const part = await vault.getPart(job.offlineBook, chunk.offlineIndex);
      if (!part) throw new Error(t("reader.error.missingPart"));
      return { audio: part.audio, boundaries: part.boundaries || [], offsets: part.sourceOffsets || [], locale: locale() };
    }
    if (job.settings.autoVoice) {
      const language = chunk.language;
      const preferred = language === "tr" ? job.settings.turkishVoice : language === "en" ? job.settings.englishVoice : "";
      if (preferred) voice = preferred;
      else {
        const { voices } = await getVoices().catch(() => ({ voices: [] }));
        voice = voices.find(item => item.Locale?.toLowerCase().startsWith(language + "-"))?.ShortName || voice;
      }
    }
    const spoken = library.pronounce(text, job.settings.pronunciationRules);
    const key = await speechCacheId([1, spoken.text, voice, job.settings.rate, job.settings.pitch, job.settings.volume]);
    let part = await vault.exportGet(key);
    if (!part && job.fixture?.audio) {
      const { audio, duration, delay } = job.fixture;
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const words = [...spoken.text.matchAll(/\S+/gu)];
      part = { audio, boundaries: words.map((word, position) => ({
        offset: Math.round(position / words.length * duration * 10000),
        duration: Math.round(duration * 10000 / words.length),
        text: word[0],
      })) };
    }
    part ??= await synthesize(spoken.text, { ...job.settings, voice }, {
      jobId: job.id, index, chunks: job.total,
      async isActive() {
        const current = await getVideoJob();
        return current?.id === job.id && current.status === "working";
      },
    });
    const boundaries = part.boundaries || [];
    return { audio: part.audio, boundaries, offsets: library.mapBoundaries(spoken, boundaries), locale: locale() };
  }

  async function progress({ id, status, completed, error, phase, waitingSince }) {
    const job = await getVideoJob();
    if (job?.id !== id || (status || "working") !== job.status) return;
    await publish(job, { status, completed: Math.max(job.completed, completed ?? 0), error, phase, waitingSince });
    if (job.status !== "working") await chrome.alarms.clear(ALARM);
  }

  async function recover() {
    await library.ready;
    const job = await getVideoJob();
    const visible = library.current().export;
    if (job?.status === "working") {
      if (visible?.jobId !== job.id) await publish(job, {}, true);
      else if (visible.status === "paused" || visible.status === "error") await publish(job, {}, false, [visible.status]);
      await run(job);
    } else {
      if (visible?.background && ["working", "paused"].includes(visible.status)) {
        if (job?.id === visible.jobId) await publish(job, {}, false, [visible.status]);
        else await library.mutate({ type: "export", jobId: visible.jobId, from: [visible.status], value: { status: "canceled" } });
      }
      await chrome.alarms.clear(ALARM);
    }
  }

  async function cancel(id) {
    const job = await getVideoJob();
    if (!job || job.id !== id || !["working", "paused"].includes(job.status) || !await setVideoJobStatus(job.id, job.status, "canceled")) return;
    await send("cancel", job.id).catch(error => reportFailure(job, "cancel_encoder", error));
    await send("discard", job.id).catch(error => reportFailure(job, "discard_output", error));
    await replaceVideoJob(null);
    await publish(job, { status: "canceled" }, false, ["working", "paused"]);
    await chrome.alarms.clear(ALARM);
  }

  async function resume(id) {
    const job = await getVideoJob();
    if (!job || job.id !== id || !["error", "paused"].includes(job.status) || library.current().export?.jobId !== job.id) return;
    if (!await setVideoJobStatus(job.id, job.status, "working")) return;
    await publish({ ...job, status: "working", error: undefined }, {}, false, [job.status]);
    await run(job);
  }

  async function pause(id) {
    const job = await getVideoJob();
    if (job?.id !== id || !await setVideoJobStatus(job.id, "working", "paused")) return;
    await send("cancel", job.id).catch(error => reportFailure(job, "pause_encoder", error));
    await publish(await getVideoJob());
    await chrome.alarms.clear(ALARM);
  }

  async function downloadPartial(id) {
    const job = await getVideoJob();
    if (job?.id !== id) return;
    if (job?.completed > 0 && ["working", "paused", "error", "done"].includes(job.status)) {
      await send("partial", job.id, library.partialExportFilename(job.filename));
    }
  }

  async function download() {
    const job = await getVideoJob();
    if (job?.status === "done") await send("download", job.id);
  }

  return {
    availability, audio, progress, download, alarm: ALARM,
    begin: (value, sender) => transition(() => begin(value, sender)),
    recover: () => transition(recover).catch(error => reportFailure(null, "recover_job", error)),
    cancel: id => transition(() => cancel(id)),
    resume: id => transition(() => resume(id)),
    pause: id => transition(() => pause(id)),
    downloadPartial,
  };
}
