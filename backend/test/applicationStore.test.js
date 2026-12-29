const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
const { createApplicationStore, STATUSES } = require("../src/services/applicationStore");

function tempStore(nowFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apps-"));
  const filePath = path.join(dir, "data", "applications.json");
  return { store: createApplicationStore({ filePath, nowFn }), filePath, dir };
}

test("create/list/get/update/delete round-trip with atomic file writes", async () => {
  const { store, filePath } = tempStore();
  const created = await store.create({
    company: "Acme", role: "Java Developer", recipientEmail: "HR@Acme.com",
    status: "PendingApproval", matchScore: 82, matchedSkills: ["Java"], tone: "concise",
    subject: "Hi", body: "Body",
  });
  assert.ok(created.id); assert.equal(created.recipientEmail, "hr@acme.com");
  assert.equal(created.sentAt, null); assert.equal(created.attempts, 0);
  assert.ok(fs.existsSync(filePath));
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ["applications.json"]); // no .tmp left
  assert.equal((await store.list()).length, 1);
  assert.equal((await store.get(created.id)).company, "Acme");
  assert.equal(await store.get("missing"), null);

  const updated = await store.update(created.id, { status: "Sent", notes: "sent via dashboard" });
  assert.equal(updated.status, "Sent"); assert.ok(updated.sentAt); assert.equal(updated.notes, "sent via dashboard");
  assert.equal(updated.createdAt, created.createdAt);

  await store.remove(created.id);
  assert.equal((await store.list()).length, 0);
  await assert.rejects(() => store.remove(created.id), /not found/i);
});

test("validation: bad status/tone/email/score and empty company+role are 400s", async () => {
  const { store } = tempStore();
  await assert.rejects(() => store.create({ company: "A", status: "Nope" }), (e) => e.statusCode === 400);
  await assert.rejects(() => store.create({ company: "A", tone: "rude" }), /tone/);
  await assert.rejects(() => store.create({ company: "A", recipientEmail: "a@b..c" }), /valid email/);
  await assert.rejects(() => store.create({ company: "A", matchScore: 101 }), /matchScore/);
  await assert.rejects(() => store.create({}), /company.*role/);
  const ok = await store.create({ role: "Dev" });
  await assert.rejects(() => store.update(ok.id, { status: "Bogus" }), (e) => e.statusCode === 400);
  await assert.rejects(() => store.update("missing-id", { status: "Sent" }), (e) => e.statusCode === 404);
  await assert.rejects(() => store.update(ok.id, { hackerField: 1 }), /No patchable/);
  assert.equal(STATUSES.length, 10);
});

test("list filters by q, status and company; invalid status filter rejected", async () => {
  const { store } = tempStore();
  await store.create({ company: "Acme", role: "Java Developer", status: "Sent", recipientEmail: "hr@acme.com" });
  await store.create({ company: "Beta", role: "React Developer", status: "Draft", recipientEmail: "jobs@beta.io" });
  assert.equal((await store.list({ q: "java" })).length, 1);
  assert.equal((await store.list({ status: "Draft" })).length, 1);
  assert.equal((await store.list({ company: "acm" })).length, 1);
  assert.equal((await store.list({ q: "beta.io" })).length, 1);
  await assert.rejects(() => store.list({ status: "Nope" }), /status/);
});

test("stats: byStatus, response/success rates, perDay(14), top companies/skills", async () => {
  const now = new Date("2026-12-28T10:00:00.000Z");
  const { store } = tempStore(() => now);
  await store.create({ company: "Acme", role: "Dev", status: "Sent", matchedSkills: ["Java", "SQL", "spring boot", "rest apis"], sentAt: now.toISOString() });
  await store.create({ company: "Acme", role: "Dev", status: "Interview", matchedSkills: ["java", "Spring Boot", "REST APIs"], sentAt: now.toISOString() });
  await store.create({ company: "Beta", role: "Dev", status: "Rejected", matchedSkills: ["React"], sentAt: now.toISOString() });
  await store.create({ company: "Beta", role: "Dev", status: "PendingApproval" });
  const stats = await store.stats(now);
  assert.equal(stats.total, 4);
  assert.equal(stats.byStatus.Sent, 1); assert.equal(stats.byStatus.PendingApproval, 1);
  assert.equal(stats.sent, 3);
  assert.equal(stats.responseRate, 66.7); // Interview + Rejected of 3 sent
  assert.equal(stats.successRate, 33.3); // Interview of 3 sent
  assert.equal(stats.perDay.length, 14);
  assert.equal(stats.perDay[13].date, "2026-12-28");
  assert.equal(stats.perDay[13].sent, 3); assert.equal(stats.perDay[13].created, 4);
  assert.deepEqual(stats.topCompanies[0], { name: "Acme", count: 2 });
  assert.deepEqual(stats.topSkills[0], { name: "Java", count: 2 });
  assert.deepEqual(stats.topSkills.find((s) => s.name === "Spring Boot"), { name: "Spring Boot", count: 2 });
  assert.deepEqual(stats.topSkills.find((s) => s.name === "REST APIs"), { name: "REST APIs", count: 2 });
  assert.equal(stats.topSkills.filter((s) => s.name.toLowerCase() === "java").length, 1);
});

test("CSV export escapes commas/quotes/newlines and neutralizes formulas", async () => {
  const { store } = tempStore();
  await store.create({
    company: 'Acme, "Inc"', role: "Dev\nLead", status: "Draft",
    notes: "=HYPERLINK(evil)\nsecond line, with comma", matchedSkills: ["Java", "SQL"],
  });
  const csv = await store.exportCsv();
  assert.match(csv, /^id,company,role,recipientEmail,status/);
  assert.ok(csv.includes('"Acme, ""Inc"""'));
  assert.ok(csv.includes("Dev Lead")); // role is CRLF-cleaned on write
  assert.ok(csv.includes('"\'=HYPERLINK(evil)\nsecond line, with comma"')); // quoted multi-line cell
  assert.ok(csv.includes("'=HYPERLINK(evil)"));
  assert.ok(csv.includes("Java; SQL"));
});

test("findDuplicate matches Sent/PendingApproval by recipient + role/company only", async () => {
  const { store } = tempStore();
  await store.create({ company: "Acme", role: "Java Developer", recipientEmail: "hr@acme.com", status: "Sent" });
  await store.create({ company: "Beta", role: "React Developer", recipientEmail: "hr@beta.io", status: "Draft" });
  assert.ok(await store.findDuplicate({ recipientEmail: "HR@acme.com", role: "java developer" }));
  assert.ok(await store.findDuplicate({ recipientEmail: "hr@acme.com", company: "ACME" }));
  assert.equal(await store.findDuplicate({ recipientEmail: "hr@acme.com", role: "Other", company: "Other" }), null);
  assert.equal(await store.findDuplicate({ recipientEmail: "hr@beta.io", role: "React Developer" }), null); // Draft does not block
  assert.equal(await store.countSentOn(new Date()), 1);
});

test("concurrent creates do not lose records (serialized writes)", async () => {
  const { store } = tempStore();
  await Promise.all(Array.from({ length: 10 }, (_, i) =>
    store.create({ company: `C${i}`, role: "Dev" })));
  assert.equal((await store.list()).length, 10);
});
