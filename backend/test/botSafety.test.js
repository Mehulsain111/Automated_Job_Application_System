const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
const bot = require("../src/services/botRunner");
const { createApplicationStore } = require("../src/services/applicationStore");
const { createSendQueue } = require("../src/services/sendQueue");

// Stubbed Gmail/draft throughout: no real email, no LinkedIn, no credentials.
function fixture(recipients) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-safety-"));
  const resume = path.join(dir, "resume.pdf"); fs.writeFileSync(resume, "%PDF-");
  const recipientsFile = path.join(dir, "recipients.json");
  fs.writeFileSync(recipientsFile, JSON.stringify(recipients));
  const store = createApplicationStore({ filePath: path.join(dir, "applications.json") });
  const sent = []; const events = [];
  const options = {
    targetJobTitle: "Java Developer", coreSkills: "Java\nSpring Boot",
    gmailAddress: "me@gmail.com", gmailAppPassword: "stub",
    applicantName: "Mehul Kumar Sain",
    recipientsFilePath: recipientsFile, resumeFilePath: resume, delayMs: 0,
    applicationStore: store,
    sendQueue: createSendQueue({ maxAttempts: 3, baseDelayMs: 0, delayFn: async () => {} }),
    createTransporter: () => ({
      verify: async () => {}, close: () => {},
      sendMail: async (mail) => { sent.push(mail); },
    }),
    draftGenerator: async ({ tone }) => ({ subject: `Application (${tone})`, body: "Hello" }),
    onStatus: (event) => events.push(event),
  };
  return { dir, resume, recipientsFile, store, sent, events, options };
}

test("blocklist filters by email, domain and company (array or string)", async () => {
  assert.equal(bot.isBlockedRecipient({ email: "hr@spam.com" }, ["hr@spam.com"]), true);
  assert.equal(bot.isBlockedRecipient({ email: "hr@mail.spam.com" }, ["spam.com"]), true);
  assert.equal(bot.isBlockedRecipient({ email: "hr@acme.com", company: "EvilCorp Ltd" }, "evilcorp"), true);
  assert.equal(bot.isBlockedRecipient({ email: "hr@acme.com", company: "Acme" }, ["spam.com"]), false);

  const f = fixture([
    { email: "hr@spam.com", status: "pending" },
    { email: "hr@acme.com", company: "Acme", status: "pending" },
  ]);
  const stats = await bot.sendJobApplications({ ...f.options, blocklist: "spam.com" });
  assert.equal(stats.sentCount, 1); assert.equal(stats.skippedCount, 1);
  assert.equal(f.sent[0].to, "hr@acme.com");
  assert.ok(f.events.some((e) => /blocklist/.test(e.message)));
  const tracked = await f.store.list();
  assert.equal(tracked.length, 1); assert.equal(tracked[0].status, "Sent");
});

test("duplicate detection skips recipient+role already Sent/PendingApproval", async () => {
  const f = fixture([{ email: "hr@acme.com", company: "Acme", status: "pending" }]);
  await f.store.create({
    company: "Acme", role: "Java Developer", recipientEmail: "hr@acme.com", status: "Sent",
  });
  const stats = await bot.sendJobApplications(f.options);
  assert.equal(stats.sentCount, 0); assert.equal(stats.skippedCount, 1);
  assert.equal(f.sent.length, 0);
  assert.ok(f.events.some((e) => /duplicate/i.test(e.message)));
});

test("daily limit counts today's Sent in store plus this run", async () => {
  const f = fixture([
    { email: "a@acme.com", status: "pending" },
    { email: "b@beta.io", status: "pending" },
    { email: "c@gamma.io", status: "pending" },
  ]);
  await f.store.create({
    company: "Old", role: "Other", recipientEmail: "old@old.io", status: "Sent",
    sentAt: new Date().toISOString(),
  });
  const stats = await bot.sendJobApplications({ ...f.options, dailyLimit: 2 });
  assert.equal(stats.sentCount, 1); // 1 already sent today + 1 this run = limit 2
  assert.equal(stats.skippedCount, 2);
  assert.ok(f.events.some((e) => /Daily limit of 2 reached/.test(e.message)));
});

test("requireApproval stores PendingApproval drafts and sends nothing", async () => {
  const f = fixture([
    { email: "hr@acme.com", company: "Acme", postContext: "Java Spring Boot Docker role", status: "pending" },
  ]);
  let transporterCreated = false;
  const stats = await bot.sendJobApplications({
    ...f.options, requireApproval: true, tone: "enthusiastic",
    createTransporter: () => { transporterCreated = true; throw new Error("must not send"); },
  });
  assert.equal(transporterCreated, false);
  assert.equal(stats.sentCount, 0); assert.equal(stats.pendingApprovalCount, 1);
  const tracked = await f.store.list({ status: "PendingApproval" });
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0].tone, "enthusiastic");
  assert.ok(tracked[0].matchScore > 0); // scored from postContext
  assert.ok(tracked[0].matchedSkills.includes("Java"));
  assert.ok(tracked[0].missingSkills.includes("Docker"));
});

test("send failures retry via queue and record attempts + lastError in tracker", async () => {
  const f = fixture([{ email: "hr@acme.com", company: "Acme", status: "pending" }]);
  let calls = 0;
  const stats = await bot.sendJobApplications({
    ...f.options,
    createTransporter: () => ({
      verify: async () => {}, close: () => {},
      sendMail: async () => { calls += 1; throw new Error("SMTP down"); },
    }),
  });
  assert.equal(calls, 3);
  assert.equal(stats.failedCount, 1);
  const tracked = await f.store.list();
  assert.equal(tracked[0].status, "Failed");
  assert.equal(tracked[0].attempts, 3);
  assert.match(tracked[0].lastError, /SMTP down/);
});

test("successful send records match score, attempts and sentAt", async () => {
  const f = fixture([
    { email: "hr@acme.com", company: "Acme", postContext: "Java and Spring Boot needed", status: "pending" },
  ]);
  const stats = await bot.sendJobApplications(f.options);
  assert.equal(stats.sentCount, 1);
  const tracked = await f.store.list();
  assert.equal(tracked[0].status, "Sent");
  assert.equal(tracked[0].attempts, 1);
  assert.ok(tracked[0].sentAt);
  assert.ok(tracked[0].matchScore >= 50);
});
