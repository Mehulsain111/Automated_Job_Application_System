const test = require("node:test");
const assert = require("node:assert/strict");
const { generateEmailDraft, parseDraft, buildFallbackDraft } = require("../src/services/emailDraft");
const base = { targetJobTitle: "Java Developer", coreSkills: "Java\nSpring Boot",
  recipient: { email: "hr@acme.com", name: "Priya", company: "Acme" },
  applicantName: "Mehul", applicantPhone: "", applicantLinkedIn: "" };

test("fallback draft is used when no OpenAI client/key is available", async () => {
  const draft = await generateEmailDraft({ ...base, openaiClient: null });
  assert.match(draft.subject, /Java Developer/);
  assert.match(draft.body, /Dear Priya,/);
  assert.match(draft.body, /Java, Spring Boot/);
  assert.match(draft.body, /Best regards,\nMehul/);
});
test("fallback is used when OpenAI call fails", async () => {
  const failing = { responses: { create: async () => { throw new Error("boom"); } } };
  const draft = await generateEmailDraft({ ...base, openaiClient: failing });
  assert.match(draft.subject, /Application for/);
});
test("well-formed OpenAI output is parsed; subject is single-line", async () => {
  const ok = { responses: { create: async () => ({ output_text: "SUBJECT: Hello\r\nBODY:\nDear team,\nHi." }) } };
  const draft = await generateEmailDraft({ ...base, openaiClient: ok });
  assert.equal(draft.subject, "Hello"); assert.match(draft.body, /Dear team/);
});
test("malformed model output falls back instead of sending garbage", () => {
  const fb = buildFallbackDraft(base);
  assert.deepEqual(parseDraft("no format here", fb), fb);
  assert.deepEqual(parseDraft("", fb), fb);
});

const { buildEmailPrompt, normalizeTone, TONES } = require("../src/services/emailDraft");

test("tones: formal/concise/enthusiastic change fallback subject, body and sign-off", async () => {
  const formal = await generateEmailDraft({ ...base, openaiClient: null, tone: "formal" });
  const concise = await generateEmailDraft({ ...base, openaiClient: null, tone: "concise" });
  const enthusiastic = await generateEmailDraft({ ...base, openaiClient: null, tone: "enthusiastic" });
  assert.match(formal.body, /Dear Priya,/); assert.match(formal.body, /Best regards,/);
  assert.match(concise.body, /Regards,/); assert.ok(concise.body.length < formal.body.length);
  assert.match(enthusiastic.subject, /Excited to apply/); assert.match(enthusiastic.body, /thrilled/);
  assert.match(enthusiastic.body, /Warm regards,/);
  assert.deepEqual(TONES, ["formal", "concise", "enthusiastic"]);
  assert.equal(normalizeTone("CONCISE"), "concise");
  assert.equal(normalizeTone("rude"), null);
  assert.equal(normalizeTone(undefined), "formal");
});

test("tone guidance and job description reach the OpenAI prompt", () => {
  const prompt = buildEmailPrompt({ ...base, tone: "enthusiastic", jobDescription: "Build payment APIs with Java." });
  assert.match(prompt, /Tone \(enthusiastic\)/);
  assert.match(prompt, /Build payment APIs/);
  const concisePrompt = buildEmailPrompt({ ...base, tone: "concise" });
  assert.match(concisePrompt, /under 120 words/);
});
