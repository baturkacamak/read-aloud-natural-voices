/** Checkpoints for the single active video job. A separate database keeps
 * version changes independent of offline documents and cached speech. */
let database;
function open() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("sesli-oku-video", 1);
    request.onupgradeneeded = () => {
      for (const name of ["job", "audio", "video"]) request.result.createObjectStore(name);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction(names, mode, action) {
  const db = await open();
  const tx = db.transaction(names, mode);
  const completed = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("Video checkpoint transaction aborted."));
  });
  return (await Promise.all([action(tx), completed]))[0];
}

export const getVideoJob = () => transaction(["job"], "readonly", tx => result(tx.objectStore("job").get("current")));

export function replaceVideoJob(job) {
  return transaction(["job", "audio", "video"], "readwrite", tx => {
    tx.objectStore("audio").clear();
    tx.objectStore("video").clear();
    if (job) tx.objectStore("job").put(job, "current");
    else tx.objectStore("job").delete("current");
  });
}

async function changeJob(id, statuses, stores, change) {
  return transaction(["job", ...stores], "readwrite", async tx => {
    const jobs = tx.objectStore("job");
    const job = await result(jobs.get("current"));
    if (job?.id !== id || !statuses.includes(job.status)) return false;
    const updated = change(job, tx);
    if (updated) jobs.put(updated, "current");
    return true;
  });
}

export const setVideoJobStatus = (id, from, status, error) =>
  changeJob(id, [from], [], job => ({ ...job, status, error }));

export const readVideoAudio = index =>
  transaction(["audio"], "readonly", tx => result(tx.objectStore("audio").get(index)));

export const saveVideoAudio = (id, index, audio) =>
  changeJob(id, ["working", "paused"], ["audio"], (job, tx) => {
    if (index >= job.completed) tx.objectStore("audio").put(audio, index);
  });

export const saveVideoSection = (id, start, end, duration, blob, caption) =>
  changeJob(id, ["working"], ["audio", "video"], (job, tx) => {
    tx.objectStore("video").put({ end, duration, blob }, start);
    tx.objectStore("audio").delete(IDBKeyRange.bound(start, end - 1));
    return { ...job, completed: end, elapsed: job.elapsed + duration, caption, error: undefined };
  });

export const readVideoSection = start =>
  transaction(["video"], "readonly", tx => result(tx.objectStore("video").get(start)));

export const readVideoPrefix = id =>
  transaction(["job", "video"], "readonly", async tx => {
    const job = await result(tx.objectStore("job").get("current"));
    if (job?.id !== id || !job.completed || !["working", "paused", "error"].includes(job.status)) return null;
    const sections = await result(tx.objectStore("video").getAll(IDBKeyRange.upperBound(job.completed, true)));
    return { job, sections };
  });

export const completeVideoJob = id =>
  changeJob(id, ["working"], ["audio", "video"], (job, tx) => {
    tx.objectStore("video").clear();
    tx.objectStore("audio").clear();
    // The finished file is stored separately. Its source is no longer needed.
    const { chunks, settings, fixture, caption, ...metadata } = job;
    return { ...metadata, status: "done" };
  });
