require("dotenv").config({ quiet: true });

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const fs = require("node:fs");
const path = require("node:path");
const nodemailer = require("nodemailer");
const { randomUUID } = require("node:crypto");

const { runAutomationBot, normalizeBlocklist, sanitizeHeaderValue } = require("./services/botRunner");
const {
  createJob, getJobSnapshot, publishJobEvent, subscribeJob, startJobCleanup,
} = require("./services/jobHub");
const {
  MAX_RESUME_BYTES, isAllowedResume, saveResume, resolveResumePath, startResumeCleanup,
} = require("./services/resumeStore");
const { isValidEmail, cleanText } = require("./services/emailUtils");
const { STATUSES, defaultApplicationStore } = require("./services/applicationStore");
const { scoreMatch } = require("./services/matchScorer");
const { generateEmailDraft, normalizeTone, TONES } = require("./services/emailDraft");
const { defaultSendQueue } = require("./services/sendQueue");

const VERSION = "2.0.0";
const parsedPort = Number(process.env.PORT || 4000);
const PORT = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536 ? parsedPort : 4000;
const DEFAULT_RESUME_FILE = path.join(__dirname, "..", "assets", "resume.pdf");

const FIELD_LIMITS = {
  targetJobTitle: 160, coreSkills: 4000, linkedinEmail: 254,
  linkedinPassword: 512, gmailAddress: 254, gmailAppPassword: 512,
  applicantName: 120, applicantPhone: 40, applicantLinkedIn: 300, resumeId: 64,
  jobTitle: 160, company: 160, recipientEmail: 254, gmailUser: 254,
};

function allowedOrigins() {
  return new Set(
    ["http://localhost:3000", "http://127.0.0.1:3000",
     ...(process.env.FRONTEND_ORIGIN ? process.env.FRONTEND_ORIGIN.split(",") : [])]
      .map((v) => v.trim()).filter(Boolean),
  );
}

function readRequiredString(body, fieldName, { trim = true } = {}) {
  const value = body?.[fieldName];
  // Passwords are not trimmed: leading/trailing spaces may be significant.
  if (typeof value !== "string" || !(trim ? value.trim() : value)) {
    throw new Error(`"${fieldName}" is required.`);
  }
  const result = trim ? value.trim() : value;
  if (result.length > FIELD_LIMITS[fieldName]) {
    throw new Error(`"${fieldName}" is too long (max ${FIELD_LIMITS[fieldName]} characters).`);
  }
  return result;
}

function readOptionalString(body, fieldName, fallback = "") {
  const value = body?.[fieldName];
  const result = typeof value === "string" && value.trim() ? value.trim() : fallback;
  return String(result || "").slice(0, FIELD_LIMITS[fieldName] || 500);
}

function readRequiredEmail(body, fieldName) {
  const value = readRequiredString(body, fieldName).toLowerCase();
  if (!isValidEmail(value)) throw new Error(`"${fieldName}" must be a valid email address.`);
  return value;
}

function readTone(body) {
  const tone = normalizeTone(body?.tone, "formal");
  if (!tone) throw new Error(`"tone" must be one of: ${TONES.join(", ")}.`);
  return tone;
}

function readBoolean(body, fieldName) {
  const value = body?.[fieldName];
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  if (["true", "1", "yes", "on"].includes(String(value).toLowerCase())) return true;
  if (["false", "0", "no", "off", ""].includes(String(value).toLowerCase())) return false;
  throw new Error(`"${fieldName}" must be a boolean.`);
}

function readDailyLimit(body) {
  const value = body?.dailyLimit;
  if (value === undefined || value === null || value === "") {
    const envLimit = Number(process.env.DAILY_LIMIT);
    return Number.isInteger(envLimit) && envLimit >= 1 && envLimit <= 200 ? envLimit : 50;
  }
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new Error('"dailyLimit" must be an integer between 1 and 200.');
  }
  return limit;
}

function readDelayMs(body) {
  const value = body?.delayMs ?? body?.delayBetweenEmailsMs;
  if (value === undefined || value === null || value === "") return undefined;
  const delay = Number(value);
  if (!Number.isInteger(delay) || delay < 0 || delay > 60000) {
    throw new Error('"delayMs" must be an integer between 0 and 60000.');
  }
  return delay;
}

function readBlocklist(body) {
  const value = body?.blocklist;
  if (value === undefined || value === null || value === "") return [];
  if (!Array.isArray(value) && typeof value !== "string") {
    throw new Error('"blocklist" must be an array or a comma-separated string.');
  }
  const entries = normalizeBlocklist(value);
  if (entries.some((entry) => entry.length > 254)) {
    throw new Error('"blocklist" entries must be at most 254 characters.');
  }
  return entries;
}

function validateStartBotPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Request body must be a JSON object.");
  }
  const requireApproval = readBoolean(body, "requireApproval") || readBoolean(body, "dryRun");
  return {
    targetJobTitle: readRequiredString(body, "targetJobTitle"),
    coreSkills: readRequiredString(body, "coreSkills"),
    linkedinEmail: readRequiredEmail(body, "linkedinEmail"),
    linkedinPassword: readRequiredString(body, "linkedinPassword", { trim: false }),
    gmailAddress: readRequiredEmail(body, "gmailAddress"),
    gmailAppPassword: readRequiredString(body, "gmailAppPassword", { trim: false }),
    applicantName: readOptionalString(body, "applicantName", process.env.APPLICANT_NAME || "Applicant"),
    applicantPhone: readOptionalString(body, "applicantPhone", process.env.APPLICANT_PHONE || ""),
    applicantLinkedIn: readOptionalString(body, "applicantLinkedIn", process.env.APPLICANT_LINKEDIN || ""),
    tone: readTone(body),
    dailyLimit: readDailyLimit(body),
    blocklist: readBlocklist(body),
    requireApproval,
    dryRun: requireApproval,
    delayMs: readDelayMs(body),
  };
}

function requireJsonObject(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Request body must be a JSON object.");
  }
  return body;
}

function readLongText(body, fieldName, maxLength, { required = false } = {}) {
  const value = body?.[fieldName];
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error(`"${fieldName}" is required.`);
    return "";
  }
  if (typeof value !== "string") throw new Error(`"${fieldName}" must be a string.`);
  if (value.length > maxLength) {
    throw new Error(`"${fieldName}" is too long (max ${maxLength} characters).`);
  }
  return value;
}

function sendError(res, error, fallbackStatus = 400) {
  const status = Number.isInteger(error?.statusCode) ? error.statusCode : fallbackStatus;
  if (status >= 500) console.error("[API error]", error.message);
  return res.status(status).json({ error: error.message || "Request failed." });
}

function createApp({
  runBot = runAutomationBot,
  applicationStore = defaultApplicationStore(),
  draftGenerator = generateEmailDraft,
  createTransporter = (options) => nodemailer.createTransport(options),
  sendQueue = defaultSendQueue(),
} = {}) {
  const app = express();
  app.disable("x-powered-by");
  let activeJobId = null; // one Puppeteer/Gmail run at a time per backend

  const resumeUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_RESUME_BYTES, files: 1 },
  });

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  app.use(express.json({ limit: "256kb" }));

  // Enforce the allowlist that was previously built but ignored (origin:"*"
  // let any website drive this API with a visitor's browser).
  const origins = allowedOrigins();
  app.use(cors({
    origin(origin, callback) {
      if (!origin || origins.has(origin)) return callback(null, true);
      return callback(new Error("Origin not allowed by CORS."));
    },
  }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "job-application-bot-api", version: VERSION, timestamp: new Date().toISOString() });
  });

  app.post("/api/upload-resume", resumeUpload.single("resume"), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "No resume file was uploaded." });
    if (!isAllowedResume(req.file)) {
      return res.status(400).json({ error: "Resume must be a valid PDF, DOC, or DOCX file (max 5MB)." });
    }
    try {
      const saved = await saveResume(req.file);
      return res.status(201).json({ resumeId: saved.resumeId, fileName: saved.fileName, sizeBytes: saved.sizeBytes });
    } catch (error) {
      console.error("[API error] resume upload failed:", error.message);
      return res.status(500).json({ error: "Unable to store the resume file." });
    }
  });

  app.post("/api/start-bot", (req, res) => {
    let payload;
    try {
      payload = validateStartBotPayload(req.body);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    if (activeJobId) {
      return res.status(409).json({ error: "An automation run is already in progress. Wait for it to finish before starting another.", jobId: activeJobId });
    }
    let resumeFilePath;
    const resumeId = readOptionalString(req.body, "resumeId", "");
    if (resumeId) {
      try {
        resumeFilePath = resolveResumePath(resumeId);
      } catch (error) {
        console.error("[API error] resume lookup failed:", error.message);
        return res.status(500).json({ error: "Unable to look up the uploaded resume." });
      }
      if (!resumeFilePath) {
        return res.status(400).json({ error: "Uploaded resume was not found. Please upload your resume again." });
      }
    }

    const jobId = randomUUID();
    createJob(jobId);
    activeJobId = jobId;
    publishJobEvent(jobId, { type: "status", phase: "queued", message: "Bot queued" });
    res.status(202).json({ jobId, message: "Bot accepted and starting in the background." });

    void Promise.resolve()
      .then(() => runBot({
        ...payload,
        applicationStore,
        sendQueue,
        ...(resumeFilePath ? { resumeFilePath } : {}),
        onStatus: (event) => publishJobEvent(jobId, event),
      }))
      .then((summary) => publishJobEvent(jobId, { type: "complete", message: "Automation run completed.", summary }))
      .catch((error) => publishJobEvent(jobId, { type: "failure", message: error.message || "Automation run failed." }))
      .finally(() => { if (activeJobId === jobId) activeJobId = null; });
  });

  app.get("/api/jobs/:jobId/events", (req, res) => {
    const snapshot = getJobSnapshot(req.params.jobId);
    if (!snapshot) return res.status(404).json({ error: "Unknown job id." });

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);

    // A job that already finished will never emit again; close instead of
    // holding the stream (and the dashboard) open forever.
    if (snapshot.status === "complete" || snapshot.status === "failed") {
      return res.end();
    }

    const unsubscribe = subscribeJob(req.params.jobId, (event) => {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      if (event.type === "complete" || event.type === "failure") {
        setTimeout(() => { if (!res.writableEnded) res.end(); }, 250);
      }
    });
    const keepAlive = setInterval(() => res.write(`: keep-alive\n\n`), 15000);
    req.on("close", () => {
      clearInterval(keepAlive);
      if (unsubscribe) unsubscribe();
      if (!res.writableEnded) res.end();
    });
  });

  // ---------------------------------------------------------------------
  // Match scoring
  // ---------------------------------------------------------------------
  app.post("/api/match-score", (req, res) => {
    try {
      const body = requireJsonObject(req.body);
      const resumeText = readLongText(body, "resumeText", 20000);
      const coreSkills = readLongText(body, "coreSkills", 4000);
      const jobDescription = readLongText(body, "jobDescription", 20000, { required: true });
      const jobTitle = cleanText(body.jobTitle, 160);
      if (!resumeText.trim() && !coreSkills.trim()) {
        throw new Error('Either "resumeText" or "coreSkills" is required.');
      }
      return res.json(scoreMatch({ resumeText, coreSkills, jobDescription, jobTitle }));
    } catch (error) {
      return sendError(res, error);
    }
  });

  // ---------------------------------------------------------------------
  // Human-in-the-loop draft generation (never sends)
  // ---------------------------------------------------------------------
  app.post("/api/drafts/generate", async (req, res) => {
    try {
      const body = requireJsonObject(req.body);
      const jobTitle = readRequiredString(body, "jobTitle");
      const recipientEmail = readRequiredEmail(body, "recipientEmail");
      const coreSkills = readLongText(body, "coreSkills", 4000, { required: true });
      const jobDescription = readLongText(body, "jobDescription", 20000);
      const resumeText = readLongText(body, "resumeText", 20000);
      const company = readOptionalString(body, "company", "");
      const applicantName = readOptionalString(body, "applicantName", process.env.APPLICANT_NAME || "Applicant");
      const tone = readTone(body);

      const draft = await draftGenerator({
        targetJobTitle: jobTitle,
        coreSkills,
        recipient: { email: recipientEmail, company, name: cleanText(body.recipientName, 120), postContext: jobDescription },
        applicantName,
        applicantPhone: readOptionalString(body, "applicantPhone", process.env.APPLICANT_PHONE || ""),
        applicantLinkedIn: readOptionalString(body, "applicantLinkedIn", process.env.APPLICANT_LINKEDIN || ""),
        tone,
        jobDescription,
      });
      const match = jobDescription
        ? scoreMatch({ resumeText, coreSkills, jobDescription, jobTitle })
        : null;
      const application = await applicationStore.create({
        company,
        role: jobTitle,
        recipientEmail,
        status: "PendingApproval",
        subject: draft.subject,
        body: draft.body,
        tone,
        source: "draft-generator",
        matchScore: match ? match.score : null,
        matchedSkills: match ? match.matchedSkills : [],
        missingSkills: match ? match.missingSkills : [],
      });
      return res.status(201).json({ application });
    } catch (error) {
      return sendError(res, error);
    }
  });

  // ---------------------------------------------------------------------
  // Application tracker.
  // NOTE: /stats and /export.csv must be registered before /:id.
  // ---------------------------------------------------------------------
  app.get("/api/applications/stats", async (_req, res) => {
    try {
      return res.json(await applicationStore.stats());
    } catch (error) {
      return sendError(res, error, 500);
    }
  });

  app.get("/api/applications/export.csv", async (req, res) => {
    try {
      const csv = await applicationStore.exportCsv({
        q: req.query.q || "", status: req.query.status || "", company: req.query.company || "",
      });
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="applications.csv"');
      return res.send(csv);
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.get("/api/applications", async (req, res) => {
    try {
      const applications = await applicationStore.list({
        q: req.query.q || "", status: req.query.status || "", company: req.query.company || "",
      });
      return res.json({ applications, total: applications.length, statuses: STATUSES });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post("/api/applications", async (req, res) => {
    try {
      const body = requireJsonObject(req.body);
      const application = await applicationStore.create({ ...body, source: body.source || "manual" });
      return res.status(201).json({ application });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.patch("/api/applications/:id", async (req, res) => {
    try {
      const body = requireJsonObject(req.body);
      const application = await applicationStore.update(req.params.id, body);
      return res.json({ application });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.delete("/api/applications/:id", async (req, res) => {
    try {
      await applicationStore.remove(req.params.id);
      return res.json({ deleted: true, id: req.params.id });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post("/api/applications/:id/reject-draft", async (req, res) => {
    try {
      const existing = await applicationStore.get(req.params.id);
      if (!existing) return res.status(404).json({ error: "Application not found." });
      if (!["PendingApproval", "Draft", "Approved"].includes(existing.status)) {
        return res.status(409).json({ error: `Only a pending draft can be discarded (current status: ${existing.status}).` });
      }
      const application = await applicationStore.update(req.params.id, { status: "Discarded" });
      return res.json({ application });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post("/api/applications/:id/approve", async (req, res) => {
    let application;
    try {
      const body = requireJsonObject(req.body);
      const gmailUser = readRequiredEmail(body, body.gmailUser ? "gmailUser" : "gmailAddress");
      const gmailAppPassword = readRequiredString(body, "gmailAppPassword", { trim: false });
      const applicantName = readOptionalString(body, "applicantName", process.env.APPLICANT_NAME || "Applicant");

      application = await applicationStore.get(req.params.id);
      if (!application) return res.status(404).json({ error: "Application not found." });
      if (!["PendingApproval", "Approved", "Draft"].includes(application.status)) {
        return res.status(409).json({ error: `Only PendingApproval/Approved/Draft applications can be approved and sent (current status: ${application.status}).` });
      }
      if (!application.recipientEmail || !isValidEmail(application.recipientEmail)) {
        return res.status(400).json({ error: "Application has no valid recipient email." });
      }
      if (!application.subject || !application.body) {
        return res.status(400).json({ error: "Application draft needs both a subject and a body before sending." });
      }

      let resumeFilePath = null;
      const resumeId = readOptionalString(body, "resumeId", "");
      if (resumeId) {
        resumeFilePath = resolveResumePath(resumeId);
        if (!resumeFilePath) {
          return res.status(400).json({ error: "Uploaded resume was not found. Please upload your resume again." });
        }
      } else if (fs.existsSync(DEFAULT_RESUME_FILE)) {
        resumeFilePath = DEFAULT_RESUME_FILE;
      }

      const transporter = createTransporter({
        service: "gmail",
        auth: { user: gmailUser, pass: gmailAppPassword },
      });
      try {
        const { attempts } = await sendQueue.enqueue(async () => {
          if (typeof transporter.verify === "function") await transporter.verify();
          return transporter.sendMail({
            from: `"${sanitizeHeaderValue(applicantName, "Applicant")}" <${gmailUser}>`,
            to: application.recipientEmail,
            subject: sanitizeHeaderValue(application.subject, `Application for ${application.role || "the role"}`),
            text: application.body,
            ...(resumeFilePath
              ? { attachments: [{ filename: `${sanitizeHeaderValue(applicantName, "Applicant").replace(/\s+/g, "_")}_Resume${path.extname(resumeFilePath).toLowerCase() || ".pdf"}`, path: resumeFilePath }] }
              : {}),
          });
        });
        const updated = await applicationStore.update(application.id, {
          status: "Sent",
          attempts: (application.attempts || 0) + attempts,
          lastError: "",
          sentAt: new Date().toISOString(),
        });
        return res.json({ application: updated });
      } catch (error) {
        const updated = await applicationStore.update(application.id, {
          status: "Failed",
          attempts: (application.attempts || 0) + (error.attempts || 1),
          lastError: error.message || "Send failed.",
        }).catch(() => application);
        return res.status(502).json({
          error: `Failed to send application email: ${error.message}`,
          application: updated,
        });
      } finally {
        if (typeof transporter.close === "function") transporter.close();
      }
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.use((_req, res) => res.status(404).json({ error: "Route not found." }));

  app.use((error, _req, res, _next) => {
    if (error instanceof multer.MulterError) {
      const message = error.code === "LIMIT_FILE_SIZE"
        ? `Resume file is too large. Max size is ${Math.round(MAX_RESUME_BYTES / (1024 * 1024))}MB.`
        : error.message;
      return res.status(400).json({ error: message });
    }
    if (error?.type === "entity.parse.failed" || error instanceof SyntaxError) {
      return res.status(400).json({ error: "Request body is not valid JSON." });
    }
    if (error?.type === "entity.too.large") {
      return res.status(413).json({ error: "Request body is too large." });
    }
    if (error?.message === "Origin not allowed by CORS.") {
      return res.status(403).json({ error: error.message });
    }
    console.error("[API error]", error.message);
    return res.status(500).json({ error: "Internal server error." });
  });

  return app;
}

if (require.main === module) {
  const app = createApp();
  const server = app.listen(PORT, () => {
    console.log(`Job application bot API v${VERSION} listening on http://localhost:${PORT}`);
  });
  startJobCleanup();
  startResumeCleanup();

  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}. Shutting down gracefully...`);
    server.close(() => process.exit(0));
    // SSE streams never end on their own; do not hang shutdown forever.
    setTimeout(() => {
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      process.exit(0);
    }, 5000).unref();
  }
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  server.on("error", (error) => {
    console.error(error.code === "EADDRINUSE" ? `Port ${PORT} is already in use.` : `[Server error] ${error.message}`);
    process.exit(1);
  });
}

module.exports = { createApp, validateStartBotPayload, VERSION };
