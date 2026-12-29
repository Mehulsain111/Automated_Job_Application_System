const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
const { createApp, validateStartBotPayload } = require("../src/server");
const { createApplicationStore } = require("../src/services/applicationStore");
const { createSendQueue } = require("../src/services/sendQueue");

// Every test uses a temp data file + stubbed transporter/draft: no real
// email is sent and no real credentials are used.
async function withApi({ transporter, draftGenerator } = {}, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api-apps-"));
  const applicationStore = createApplicationStore({ filePath: path.join(dir, "applications.json") });
  const sentMail = [];
  const app = createApp({
    runBot: async () => ({}),
    applicationStore,
    sendQueue: createSendQueue({ maxAttempts: 3, baseDelayMs: 0, delayFn: async () => {} }),
    createTransporter: () => transporter || {
      verify: async () => {}, close: () => {},
      sendMail: async (mail) => { sentMail.push(mail); return { messageId: "stub" }; },
    },
    ...(draftGenerator ? { draftGenerator } : {}),
  });
  const server = app.listen(0);
  await new Promise((r) => server.on("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* csv */ }
    return { status: res.status, json, text, headers: res.headers };
  };
  try { await fn({ base, call, sentMail, applicationStore }); }
  finally { server.closeAllConnections?.(); server.close(); }
}

test("applications CRUD + filters + validation errors", async () => {
  await withApi({}, async ({ call }) => {
    const created = await call("POST", "/api/applications", {
      company: "Acme", role: "Java Developer", recipientEmail: "hr@acme.com", status: "Draft",
    });
    assert.equal(created.status, 201);
    const id = created.json.application.id;
    assert.equal((await call("POST", "/api/applications", { company: "X", status: "Nope" })).status, 400);
    assert.equal((await call("POST", "/api/applications", {})).status, 400);

    const list = await call("GET", "/api/applications?q=java&status=Draft");
    assert.equal(list.json.total, 1);
    assert.equal((await call("GET", "/api/applications?status=Nope")).status, 400);

    const patched = await call("PATCH", `/api/applications/${id}`, { status: "Interview", notes: "Round 1 done" });
    assert.equal(patched.json.application.status, "Interview");
    assert.equal(patched.json.application.notes, "Round 1 done");
    assert.equal((await call("PATCH", `/api/applications/${id}`, { status: "Bogus" })).status, 400);
    assert.equal((await call("PATCH", "/api/applications/unknown-id", { status: "Sent" })).status, 404);

    assert.equal((await call("DELETE", `/api/applications/${id}`)).status, 200);
    assert.equal((await call("DELETE", `/api/applications/${id}`)).status, 404);
    assert.equal((await call("GET", "/api/applications")).json.total, 0);
  });
});

test("stats and export.csv routes are not captured by :id", async () => {
  await withApi({}, async ({ call }) => {
    await call("POST", "/api/applications", { company: 'Acme, "Inc"', role: "Dev", status: "Sent", matchedSkills: ["Java"] });
    await call("POST", "/api/applications", { company: "Beta", role: "Dev", status: "Offer", matchedSkills: ["Java", "SQL"] });
    const stats = await call("GET", "/api/applications/stats");
    assert.equal(stats.status, 200);
    assert.equal(stats.json.total, 2); assert.equal(stats.json.sent, 2);
    assert.equal(stats.json.responseRate, 50); assert.equal(stats.json.perDay.length, 14);
    assert.deepEqual(stats.json.topSkills[0], { name: "Java", count: 2 });

    const csv = await call("GET", "/api/applications/export.csv");
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-type"), /text\/csv/);
    assert.match(csv.headers.get("content-disposition"), /attachment; filename="applications\.csv"/);
    assert.ok(csv.text.includes('"Acme, ""Inc"""'));
  });
});

test("match-score endpoint validates input and scores", async () => {
  await withApi({}, async ({ call }) => {
    const ok = await call("POST", "/api/match-score", {
      resumeText: "Java Spring Boot REST APIs SQL",
      jobDescription: "Java Spring Boot Docker Kubernetes",
    });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.matchedSkills.includes("Java"));
    assert.ok(ok.json.missingSkills.includes("Docker"));
    assert.ok(ok.json.breakdown && ok.json.explanation);
    assert.equal((await call("POST", "/api/match-score", { resumeText: "Java" })).status, 400);
    assert.equal((await call("POST", "/api/match-score", { jobDescription: "Java" })).status, 400);
    assert.equal((await call("POST", "/api/match-score", {
      resumeText: "x".repeat(20001), jobDescription: "Java",
    })).status, 400);
  });
});

test("drafts/generate creates PendingApproval without sending; approve sends via queue; reject discards", async () => {
  await withApi({}, async ({ call, sentMail }) => {
    const generated = await call("POST", "/api/drafts/generate", {
      applicantName: "Mehul Kumar Sain", coreSkills: "Java\nSpring Boot",
      jobTitle: "Java Developer", company: "Acme", recipientEmail: "hr@acme.com",
      jobDescription: "Java Spring Boot Docker", tone: "enthusiastic",
    });
    assert.equal(generated.status, 201);
    const draft = generated.json.application;
    assert.equal(draft.status, "PendingApproval");
    assert.equal(draft.tone, "enthusiastic");
    assert.match(draft.subject, /Excited/);
    assert.ok(draft.matchScore > 0);
    assert.equal(sentMail.length, 0); // nothing sent yet

    assert.equal((await call("POST", "/api/drafts/generate", {
      coreSkills: "Java", jobTitle: "Dev", recipientEmail: "bad", tone: "formal",
    })).status, 400);
    assert.equal((await call("POST", "/api/drafts/generate", {
      coreSkills: "Java", jobTitle: "Dev", recipientEmail: "hr@acme.com", tone: "rude",
    })).status, 400);

    // Edit then approve with stubbed Gmail.
    await call("PATCH", `/api/applications/${draft.id}`, { subject: "Edited subject", body: "Edited body" });
    const approved = await call("POST", `/api/applications/${draft.id}/approve`, {
      gmailUser: "mehul@gmail.com", gmailAppPassword: "stub-app-password", applicantName: "Mehul Kumar Sain",
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.application.status, "Sent");
    assert.ok(approved.json.application.sentAt);
    assert.equal(approved.json.application.attempts, 1);
    assert.equal(sentMail.length, 1);
    assert.equal(sentMail[0].to, "hr@acme.com");
    assert.equal(sentMail[0].subject, "Edited subject");
    // Approving an already-sent application conflicts.
    assert.equal((await call("POST", `/api/applications/${draft.id}/approve`, {
      gmailUser: "mehul@gmail.com", gmailAppPassword: "x",
    })).status, 409);

    const second = await call("POST", "/api/drafts/generate", {
      coreSkills: "Java", jobTitle: "Java Developer", company: "Beta",
      recipientEmail: "hr@beta.io", tone: "formal",
    });
    const rejected = await call("POST", `/api/applications/${second.json.application.id}/reject-draft`, {});
    assert.equal(rejected.json.application.status, "Discarded");
    assert.equal((await call("POST", "/api/applications/unknown/reject-draft", {})).status, 404);
    assert.equal(sentMail.length, 1);
  });
});

test("approve failure retries, records attempts + lastError, returns 502", async () => {
  let calls = 0;
  const failing = {
    verify: async () => {}, close: () => {},
    sendMail: async () => { calls += 1; throw new Error("SMTP down"); },
  };
  await withApi({ transporter: failing }, async ({ call }) => {
    const created = await call("POST", "/api/applications", {
      company: "Acme", role: "Dev", recipientEmail: "hr@acme.com",
      status: "PendingApproval", subject: "Hi", body: "Body",
    });
    const res = await call("POST", `/api/applications/${created.json.application.id}/approve`, {
      gmailUser: "mehul@gmail.com", gmailAppPassword: "stub",
    });
    assert.equal(res.status, 502);
    assert.equal(calls, 3); // bounded retries
    assert.equal(res.json.application.status, "Failed");
    assert.equal(res.json.application.attempts, 3);
    assert.match(res.json.application.lastError, /SMTP down/);
  });
});

test("start-bot payload: safety fields validated (tone/dailyLimit/blocklist/delay/approval)", () => {
  const valid = {
    targetJobTitle: "Java Developer", coreSkills: "Java",
    linkedinEmail: "me@example.org", linkedinPassword: "x",
    gmailAddress: "me@gmail.com", gmailAppPassword: "y",
  };
  const payload = validateStartBotPayload({
    ...valid, tone: "concise", dailyLimit: 20, blocklist: "hr@spam.com, EvilCorp",
    requireApproval: true, delayMs: 1000,
  });
  assert.equal(payload.tone, "concise");
  assert.equal(payload.dailyLimit, 20);
  assert.deepEqual(payload.blocklist, ["hr@spam.com", "evilcorp"]);
  assert.equal(payload.requireApproval, true);
  assert.equal(payload.delayMs, 1000);
  const defaults = validateStartBotPayload(valid);
  assert.equal(defaults.tone, "formal"); assert.equal(defaults.dailyLimit, 50);
  assert.equal(defaults.requireApproval, false);
  assert.throws(() => validateStartBotPayload({ ...valid, tone: "rude" }), /tone/);
  assert.throws(() => validateStartBotPayload({ ...valid, dailyLimit: 0 }), /dailyLimit/);
  assert.throws(() => validateStartBotPayload({ ...valid, dailyLimit: 201 }), /dailyLimit/);
  assert.throws(() => validateStartBotPayload({ ...valid, dailyLimit: 2.5 }), /dailyLimit/);
  assert.throws(() => validateStartBotPayload({ ...valid, delayMs: -1 }), /delayMs/);
  assert.throws(() => validateStartBotPayload({ ...valid, blocklist: 42 }), /blocklist/);
});
