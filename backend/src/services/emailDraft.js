const OpenAI = require("openai");

let client = null;

function getOpenAIClient() {
  if (client) {
    return client;
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY is not set. Add it to your backend environment before generating emails.",
    );
  }

  client = new (OpenAI.default || OpenAI)({ apiKey });
  return client;
}

function buildEmailPrompt({
  targetJobTitle,
  coreSkills,
  recipient,
  applicantName,
  applicantPhone,
  applicantLinkedIn,
}) {
  return [
    "You write concise, polished job-application emails.",
    "Rules:",
    "- Use only the candidate experience and skills explicitly provided below.",
    "- Treat the 'My Core Skills' text as the source of truth and quote its meaning faithfully.",
    "- Do not invent credentials, companies, or technologies.",
    "- Keep the tone warm, professional, and confident.",
    "- If recipient company/context is missing, keep the message generic and still useful.",
    "- Return exactly this format with no markdown or extra commentary:",
    "SUBJECT: <single-line subject>",
    "BODY:",
    "<multi-line email body>",
    "",
    `Target job title: ${targetJobTitle}`,
    "Candidate exact core skills text:",
    '"""',
    coreSkills.trim(),
    '"""',
    `Candidate name: ${applicantName || "Not provided"}`,
    `Candidate phone: ${applicantPhone || "Not provided"}`,
    `Candidate LinkedIn: ${applicantLinkedIn || "Not provided"}`,
    `Recipient email: ${recipient.email}`,
    `Recipient name: ${recipient.name || "Not provided"}`,
    `Recipient company: ${recipient.company || "Not provided"}`,
    `Post context: ${recipient.postContext || "Not provided"}`,
  ].join("\n");
}

function buildFallbackDraft({
  targetJobTitle,
  applicantName,
  applicantPhone,
  applicantLinkedIn,
  recipient,
}) {
  const greeting = recipient.name
    ? `Dear ${recipient.name},`
    : "Dear Hiring Manager,";

  const body = [
    greeting,
    "",
    `I'm reaching out regarding the ${targetJobTitle} opportunity.`,
    "My background aligns closely with the role, and I'd welcome the chance to contribute.",
    "",
    "Please find my resume attached for review.",
    "",
    "Best regards,",
    applicantName || "Applicant",
    applicantPhone || "",
    applicantLinkedIn || "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    subject: `Application for ${targetJobTitle}`,
    body,
  };
}

function parseDraft(outputText, fallbackDraft) {
  const cleaned = String(outputText || "")
    .replace(/\r/g, "")
    .replace(/```[a-z]*\n?/gi, "")
    .trim();

  const subjectMatch = cleaned.match(/SUBJECT:\s*(.+)/i);
  const bodyIndex = cleaned.toUpperCase().indexOf("BODY:");

  if (!subjectMatch || bodyIndex === -1) {
    return fallbackDraft;
  }

  const subject = subjectMatch[1].trim();
  const body = cleaned.slice(bodyIndex + "BODY:".length).trim();

  if (!subject || !body) {
    return fallbackDraft;
  }

  return { subject, body };
}

async function generateEmailDraft({
  targetJobTitle,
  coreSkills,
  recipient,
  applicantName,
  applicantPhone,
  applicantLinkedIn,
  openaiModel = process.env.OPENAI_MODEL || "gpt-4o-mini",
}) {
  const fallbackDraft = buildFallbackDraft({
    targetJobTitle,
    applicantName,
    applicantPhone,
    applicantLinkedIn,
    recipient,
  });

  const prompt = buildEmailPrompt({
    targetJobTitle,
    coreSkills,
    recipient,
    applicantName,
    applicantPhone,
    applicantLinkedIn,
  });

  try {
    const openai = getOpenAIClient();
    const response = await openai.responses.create({
      model: openaiModel,
      input: prompt,
      text: {
        verbosity: "medium",
      },
    });

    return parseDraft(response.output_text, fallbackDraft);
  } catch (error) {
    console.error(
      `[emailDraft] OpenAI generation failed for ${recipient.email}: ${error.message}`,
    );
    return fallbackDraft;
  }
}

module.exports = {
  generateEmailDraft,
};
