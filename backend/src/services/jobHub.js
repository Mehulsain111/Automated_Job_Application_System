const { EventEmitter } = require("node:events");

const jobs = new Map();
const MAX_HISTORY_ITEMS = 100;
const MAX_JOBS = 200;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

function now() {
  return new Date().toISOString();
}

function createJob(jobId) {
  if (jobs.size >= MAX_JOBS) {
    pruneExpiredJobs();
  }

  const job = {
    id: jobId,
    status: "queued",
    phase: "queued",
    createdAt: now(),
    updatedAt: now(),
    events: [],
    result: null,
    error: null,
    emitter: new EventEmitter(),
  };

  jobs.set(jobId, job);
  return job;
}

function ensureJob(jobId) {
  return jobs.get(jobId) || createJob(jobId);
}

function getJobSnapshot(jobId) {
  const job = jobs.get(jobId);
  if (!job) {
    return null;
  }

  return {
    id: job.id,
    status: job.status,
    phase: job.phase,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    result: job.result,
    error: job.error,
    events: job.events,
  };
}

function publishJobEvent(jobId, event) {
  const job = ensureJob(jobId);
  const payload = {
    ...event,
    timestamp: event.timestamp || now(),
  };

  job.updatedAt = payload.timestamp;

  if (payload.type === "status" && payload.phase) {
    job.status = "running";
    job.phase = payload.phase;
  }

  if (payload.type === "complete") {
    job.status = "complete";
    job.phase = "complete";
    job.result = payload.summary || payload.result || null;
  }

  if (payload.type === "failure") {
    job.status = "failed";
    job.phase = "failed";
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
  const job = ensureJob(jobId);
  job.emitter.on("event", listener);

  return () => {
    job.emitter.off("event", listener);
  };
}

function pruneExpiredJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;

  for (const [jobId, job] of jobs.entries()) {
    const updatedAt = Date.parse(job.updatedAt);
    if (Number.isFinite(updatedAt) && updatedAt < cutoff) {
      job.emitter.removeAllListeners();
      jobs.delete(jobId);
    }
  }
}

function startJobCleanup() {
  const timer = setInterval(pruneExpiredJobs, CLEANUP_INTERVAL_MS);
  timer.unref();
  return timer;
}

module.exports = {
  createJob,
  getJobSnapshot,
  publishJobEvent,
  subscribeJob,
  startJobCleanup,
};
