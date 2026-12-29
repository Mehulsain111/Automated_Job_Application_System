const test = require("node:test");
const assert = require("node:assert/strict");
const { sendWithRetry, createSendQueue } = require("../src/services/sendQueue");

test("succeeds first try without delaying", async () => {
  let delays = 0;
  const { result, attempts } = await sendWithRetry(async () => "ok", {
    delayFn: async () => { delays += 1; },
  });
  assert.equal(result, "ok"); assert.equal(attempts, 1); assert.equal(delays, 0);
});

test("retries with exponential backoff then succeeds (injectable delay)", async () => {
  const backoffs = [];
  let calls = 0;
  const { attempts } = await sendWithRetry(async () => {
    calls += 1;
    if (calls < 3) throw new Error("temporary SMTP failure");
    return "sent";
  }, { maxAttempts: 3, baseDelayMs: 100, delayFn: async (ms) => { backoffs.push(ms); } });
  assert.equal(attempts, 3);
  assert.deepEqual(backoffs, [100, 200]); // exponential
});

test("gives up after maxAttempts and annotates attempts/lastError", async () => {
  let calls = 0;
  await assert.rejects(
    () => sendWithRetry(async () => { calls += 1; throw new Error("mailbox full"); },
      { maxAttempts: 3, baseDelayMs: 1, delayFn: async () => {} }),
    (error) => error.attempts === 3 && error.lastError === "mailbox full",
  );
  assert.equal(calls, 3);
});

test("queue runs tasks sequentially in order", async () => {
  const queue = createSendQueue({ baseDelayMs: 0, delayFn: async () => {} });
  const order = [];
  const task = (name, ms) => async () => {
    await new Promise((r) => setTimeout(r, ms));
    order.push(name);
    return name;
  };
  const results = await Promise.all([
    queue.enqueue(task("first", 20)),
    queue.enqueue(task("second", 0)),
    queue.enqueue(task("third", 0)),
  ]);
  assert.deepEqual(order, ["first", "second", "third"]);
  assert.deepEqual(results.map((r) => r.result), ["first", "second", "third"]);
});
