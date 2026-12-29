const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
const bot = require("../src/services/botRunner");
const { createApplicationStore } = require("../src/services/applicationStore");
const { createSendQueue } = require("../src/services/sendQueue");

test("buildSearchUrl encodes the job title", () => {
  assert.match(bot.buildSearchUrl("Java Developer & Lead"), /keywords=Java%20Developer%20%26%20Lead/);
});
test("filterFoundEmails drops platform/own/placeholder, keeps lookalike domains", () => {
  const out = bot.filterFoundEmails(
    ["noreply@linkedin.com", "x@sub.sentry.io", "me@gmail.com", "a@example.com", "hr@linkedin-jobs.io", "hr@acme.com"],
    ["me@gmail.com"]);
  assert.deepEqual(out, ["hr@linkedin-jobs.io", "hr@acme.com"]);
});
test("validatePreflight: missing resume throws; missing OpenAI key does not", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-"));
  const resume = path.join(dir, "resume.pdf"); fs.writeFileSync(resume, "%PDF-");
  const saved = process.env.OPENAI_API_KEY; delete process.env.OPENAI_API_KEY;
  try {
    assert.deepEqual(bot.validatePreflight({ resumeFilePath: resume, gmailAddress: "a@b.com", gmailAppPassword: "x" }), { openAiConfigured: false });
    assert.throws(() => bot.validatePreflight({ resumeFilePath: path.join(dir,"no.pdf"), gmailAddress: "a@b.com", gmailAppPassword: "x" }), /Resume file not found/);
  } finally { if (saved) process.env.OPENAI_API_KEY = saved; }
});
test("sendJobApplications with stubbed Gmail/draft: sends once, persists status, skips sent/placeholder", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-"));
  const resume = path.join(dir, "resume.pdf"); fs.writeFileSync(resume, "%PDF-");
  const recipientsFile = path.join(dir, "recipients.json");
  fs.writeFileSync(recipientsFile, JSON.stringify([
    { email: "hr@acme.com", status: "pending" },
    { email: "done@acme.com", status: "sent" },
    { email: "x@example.com", status: "pending" },
  ]));
  const sent = [];
  const stats = await bot.sendJobApplications({
    targetJobTitle: "Java Developer", coreSkills: "Java",
    gmailAddress: "me@gmail.com", gmailAppPassword: "app-pass",
    applicantName: 'Mehul"\r\nBcc: evil@x.z', recipientsFilePath: recipientsFile,
    resumeFilePath: resume, delayBetweenEmailsMs: 0,
    applicationStore: createApplicationStore({ filePath: path.join(dir, "applications.json") }),
    sendQueue: createSendQueue({ baseDelayMs: 0, delayFn: async () => {} }),
    createTransporter: () => ({ verify: async () => {}, close: () => {},
      sendMail: async (m) => { sent.push(m); } }),
    draftGenerator: async () => ({ subject: "Hi\r\nInjected: 1", body: "Hello" }),
  });
  assert.deepEqual(stats, { processedCount: 1, sentCount: 1, failedCount: 0, skippedCount: 0, pendingApprovalCount: 0 });
  assert.equal(sent.length, 1); assert.equal(sent[0].to, "hr@acme.com");
  assert.ok(!/[\r\n]/.test(sent[0].from) && !/[\r\n]/.test(sent[0].subject));
  assert.equal(sent[0].attachments[0].path, resume);
  const stored = JSON.parse(fs.readFileSync(recipientsFile, "utf8"));
  assert.equal(stored.find(r => r.email === "hr@acme.com").status, "sent");
});
test("recipients save is atomic JSON round-trip", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-"));
  const file = path.join(dir, "data", "recipients.json");
  await bot.saveRecipients(file, [{ email: "hr@acme.com", status: "pending" }]);
  assert.deepEqual(await bot.loadRecipients(file), [
    { email: "hr@acme.com", name: "", company: "", postContext: "", status: "pending" }]);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["recipients.json"]); // no .tmp left
});
