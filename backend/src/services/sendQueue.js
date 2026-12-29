"use strict";
/**
 * Bounded-retry send queue.
 *
 * Tasks run one at a time (Gmail sends are never parallel), each with up to
 * maxAttempts tries and exponential backoff between them. The delay function
 * is injectable so tests never actually wait.
 *
 * Env: SEND_MAX_ATTEMPTS (default 3), SEND_RETRY_BASE_MS (default 1000).
 */

function parseBoundedInt(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

const defaultDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run taskFn(attempt) with retries.
 * Resolves { result, attempts }; rejects with the last error, annotated
 * with .attempts and .lastError so callers can record them on the tracker.
 */
async function sendWithRetry(taskFn, {
  maxAttempts = parseBoundedInt(process.env.SEND_MAX_ATTEMPTS, 3, 1, 5),
  baseDelayMs = parseBoundedInt(process.env.SEND_RETRY_BASE_MS, 1000, 0, 60000),
  maxDelayMs = 30000,
  delayFn = defaultDelay,
  onRetry = () => {},
} = {}) {
  const attemptsAllowed = parseBoundedInt(maxAttempts, 3, 1, 5);
  let lastError = null;
  for (let attempt = 1; attempt <= attemptsAllowed; attempt += 1) {
    try {
      const result = await taskFn(attempt);
      return { result, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (attempt >= attemptsAllowed) break;
      const backoffMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      onRetry({ attempt, nextAttempt: attempt + 1, backoffMs, error });
      if (backoffMs > 0) await delayFn(backoffMs);
    }
  }
  const failure = lastError instanceof Error ? lastError : new Error(String(lastError || "Send failed."));
  failure.attempts = attemptsAllowed;
  failure.lastError = failure.message;
  throw failure;
}

/** Sequential queue: enqueue(taskFn, retryOptions) -> Promise<{result, attempts}> */
function createSendQueue(defaultOptions = {}) {
  let chain = Promise.resolve();
  let pending = 0;
  function enqueue(taskFn, options = {}) {
    pending += 1;
    const run = chain.then(
      () => sendWithRetry(taskFn, { ...defaultOptions, ...options }),
      () => sendWithRetry(taskFn, { ...defaultOptions, ...options }),
    );
    chain = run.catch(() => {});
    return run.finally(() => { pending -= 1; });
  }
  return { enqueue, get pendingCount() { return pending; } };
}

let sharedQueue = null;
function defaultSendQueue() {
  if (!sharedQueue) sharedQueue = createSendQueue();
  return sharedQueue;
}

module.exports = { sendWithRetry, createSendQueue, defaultSendQueue, parseBoundedInt };
