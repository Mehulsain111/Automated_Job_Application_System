const test = require("node:test");
const assert = require("node:assert/strict");
const hub = require("../src/services/jobHub");
test.beforeEach(() => hub._clearJobsForTests());

test("job lifecycle: queued -> running -> complete, snapshot is a copy", () => {
  hub.createJob("j1");
  hub.publishJobEvent("j1", { type: "status", phase: "scraping", message: "go" });
  hub.publishJobEvent("j1", { type: "complete", summary: { emailsSent: 2 } });
  const snap = hub.getJobSnapshot("j1");
  assert.equal(snap.status, "complete"); assert.equal(snap.result.emailsSent, 2);
  snap.events.push({ type: "hacked" });
  assert.equal(hub.getJobSnapshot("j1").events.length, 2);
});
test("terminal jobs ignore late events; unknown jobs are not fabricated", () => {
  hub.createJob("j2");
  hub.publishJobEvent("j2", { type: "failure", message: "nope" });
  assert.equal(hub.publishJobEvent("j2", { type: "status", phase: "sending" }), null);
  assert.equal(hub.getJobSnapshot("j2").status, "failed");
  assert.equal(hub.subscribeJob("missing", () => {}), null);
  assert.equal(hub.getJobSnapshot("missing"), null);
});
test("subscribers receive events and can unsubscribe", () => {
  hub.createJob("j3"); const seen = [];
  const off = hub.subscribeJob("j3", (e) => seen.push(e.type));
  hub.publishJobEvent("j3", { type: "status", phase: "queued" });
  off(); hub.publishJobEvent("j3", { type: "status", phase: "sending" });
  assert.deepEqual(seen, ["status"]);
});
