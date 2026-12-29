const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp, validateStartBotPayload } = require("../src/server");
const hub = require("../src/services/jobHub");

async function withServer(runBot, fn) {
  const server = createApp({ runBot }).listen(0);
  await new Promise(r => server.on("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.closeAllConnections?.(); server.close(); }
}
const validBody = { targetJobTitle: "Java Developer", coreSkills: "Java",
  linkedinEmail: "me@example.org", linkedinPassword: " secret ",
  gmailAddress: "me@gmail.com", gmailAppPassword: "app pass" };

test("validateStartBotPayload trims fields but not passwords, rejects bad email/length", () => {
  const p = validateStartBotPayload(validBody);
  assert.equal(p.linkedinPassword, " secret ");
  assert.throws(() => validateStartBotPayload({ ...validBody, gmailAddress: "a@b..c" }), /valid email/);
  assert.throws(() => validateStartBotPayload({ ...validBody, coreSkills: "x".repeat(4001) }), /too long/);
  assert.throws(() => validateStartBotPayload(null), /JSON object/);
});
test("health, 404, malformed JSON, and CORS allowlist", async () => {
  await withServer(async () => ({}), async (base) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    const bad = await fetch(`${base}/api/start-bot`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: "{not json" });
    assert.equal(bad.status, 400);
    const evil = await fetch(`${base}/health`, { headers: { Origin: "https://evil.example" } });
    assert.notEqual(evil.headers.get("access-control-allow-origin"), "*");
    const good = await fetch(`${base}/health`, { headers: { Origin: "http://localhost:3000" } });
    assert.equal(good.headers.get("access-control-allow-origin"), "http://localhost:3000");
    assert.equal(good.headers.get("x-powered-by"), null);
  });
});
test("start-bot validation, single-run guard, and SSE snapshot for finished job", async () => {
  hub._clearJobsForTests();
  let release; const gate = new Promise(r => { release = r; });
  await withServer(async () => { await gate; return { emailsSent: 0 }; }, async (base) => {
    const post = (body) => fetch(`${base}/api/start-bot`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post({})).status, 400);
    const first = await post(validBody); assert.equal(first.status, 202);
    const { jobId } = await first.json();
    assert.equal((await post(validBody)).status, 409); // already running
    release();
    await new Promise(r => setTimeout(r, 50));
    const sse = await fetch(`${base}/api/jobs/${jobId}/events`);
    assert.equal(sse.status, 200);
    assert.match(await sse.text(), /"status":"complete"/); // stream ends, does not hang
    assert.equal((await fetch(`${base}/api/jobs/unknown/events`)).status, 404);
  });
});
test("resume upload accepts PDF, rejects disguised file", async () => {
  await withServer(async () => ({}), async (base) => {
    const upload = (name, type, body) => {
      const form = new FormData();
      form.append("resume", new Blob([body], { type }), name);
      return fetch(`${base}/api/upload-resume`, { method: "POST", body: form });
    };
    const ok = await upload("resume.pdf", "application/pdf", "%PDF-1.7 hello");
    assert.equal(ok.status, 201); assert.ok((await ok.json()).resumeId);
    assert.equal((await upload("resume.pdf", "application/pdf", "MZ evil")).status, 400);
    assert.equal((await upload("resume.exe", "application/octet-stream", "MZ")).status, 400);
  });
});
