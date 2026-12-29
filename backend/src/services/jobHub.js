const { EventEmitter } = require("node:events");

const jobs = new Map();
const MAX_HISTORY_ITEMS = 100;
const MAX_JOBS = 200;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const TERMINAL = new Set(["complete", "failed"]);

function now() { return new Date().toISOString(); }

function pruneExpiredJobs(nowMs = Date.now()) {
  const cutoff = nowMs - JOB_TTL_MS;
  let removed = 0;
  for (const [jobId, job] of jobs.entries()) {
    const updatedAt = Date.parse(job.updatedAt);
    if (Number.isFinite(updatedAt) && updatedAt < cutoff) {
      job.emitter.removeAllListeners();
      jobs.delete(jobId);
      removed += 1;
    }
  }
  return removed;
}

function makeRoomForJob() {
  if (jobs.size < MAX_JOBS) return;
  pruneExpiredJobs();
  // Still full: evict oldest finished jobs first so the map stays bounded
  // even when nothing has expired yet.
  for (const [jobId, job] of jobs.entries()) {
    if (jobs.size < MAX_JOBS) break;
    if (TERMINAL.has(job.status)) {
      job.emitter.removeAllListeners();
      jobs.delete(jobId);
    }
  }
}

function createJob(jobId) {
  const existing = jobs.get(jobId);
  if (existing) return existing; // never silently wipe a live job's history
  makeRoomForJob();
  const emitter = new EventEmitter();
  emitter.setMaxListeners(50); // many dashboard tabs may watch one job (SSE)
  const job = {
    id: jobId, status: "queued", phase: "queued",
    createdAt: now(), updatedAt: now(), events: [],
    result: null, error: null, emitter,
  };
  jobs.set(jobId, job);
  return job;
}

function getJobSnapshot(jobId) {
  const job = jobs.get(jobId);
  if (!job) return null;
  return {
    id: job.id, status: job.status, phase: job.phase,
    createdAt: job.createdAt, updatedAt: job.updatedAt,
    result: job.result, error: job.error,
    events: [...job.events], // copy: callers must not mutate hub state
  };
}

function publishJobEvent(jobId, event) {
  const job = jobs.get(jobId) || createJob(jobId);
  if (TERMINAL.has(job.status)) return null; // late events cannot resurrect a finished job
  const payload = { ...event, timestamp: event.timestamp || now() };
  job.updatedAt = payload.timestamp;
  if (payload.type === "status" && payload.phase) {
    job.status = "running"; job.phase = payload.phase;
  }
  if (payload.type === "complete") {
    job.status = "complete"; job.phase = "complete";
    job.result = payload.summary || payload.result || null;
  }
  if (payload.type === "failure") {
    job.status = "failed"; job.phase = "failed";
    job.error = payload.message || payload.error || "Unknown failure";
  }
  job.events.push(payload);
  if (job.events.length > MAX_HISTORY_ITEMS) {
    job.events.splice(0, job.events.length - MAX_HISTORY_ITEMS);
  }
  job.emitter.emit("event", payload);
  return payload;
}

function subscribeJob(jobId, listener) {
  const job = jobs.get(jobId);
  if (!job) return null; // do not fabricate jobs for unknown ids
  job.emitter.on("event", listener);
  return () => job.emitter.off("event", listener);
}

function startJobCleanup() {
  const timer = setInterval(() => pruneExpiredJobs(), CLEANUP_INTERVAL_MS);
  timer.unref();
  return timer;
}

module.exports = {
  createJob, getJobSnapshot, publishJobEvent, subscribeJob,
  startJobCleanup, pruneExpiredJobs,
  _clearJobsForTests: () => { for (const j of jobs.values()) j.emitter.removeAllListeners(); jobs.clear(); },
};
