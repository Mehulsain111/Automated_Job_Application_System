require("dotenv").config({ quiet: true });

const express = require("express");
const cors = require("cors");
const { randomUUID } = require("node:crypto");

const { runAutomationBot } = require("./services/botRunner");
const {
  createJob,
  getJobSnapshot,
  publishJobEvent,
  subscribeJob,
  startJobCleanup,
} = require("./services/jobHub");

const PORT = Number(process.env.PORT || 4000);
const app = express();

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const allowedOrigins = new Set(
  [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    ...(process.env.FRONTEND_ORIGIN
      ? process.env.FRONTEND_ORIGIN.split(",")
      : []),
  ]
    .map((value) => value.trim())
    .filter(Boolean),
);

app.use(express.json({ limit: "100kb" }));

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }

      callback(null, false);
    },
    credentials: true,
  }),
);

function readRequiredString(body, fieldName) {
  const value = body?.[fieldName];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`"${fieldName}" is required.`);
  }

  return value.trim();
}

function readOptionalString(body, fieldName, fallback = "") {
  const value = body?.[fieldName];
  return typeof value === "string" ? value.trim() : fallback;
}

function readRequiredEmail(body, fieldName) {
  const value = readRequiredString(body, fieldName);
  if (!EMAIL_PATTERN.test(value)) {
    throw new Error(`"${fieldName}" must be a valid email address.`);
  }

  return value;
}

function validateStartBotPayload(body) {
  return {
    targetJobTitle: readRequiredString(body, "targetJobTitle"),
    coreSkills: readRequiredString(body, "coreSkills"),
    linkedinEmail: readRequiredEmail(body, "linkedinEmail"),
    linkedinPassword: readRequiredString(body, "linkedinPassword"),
    gmailAddress: readRequiredEmail(body, "gmailAddress"),
    gmailAppPassword: readRequiredString(body, "gmailAppPassword"),
    applicantName: readOptionalString(
      body,
      "applicantName",
      process.env.APPLICANT_NAME || "Applicant",
    ),
    applicantPhone: readOptionalString(
      body,
      "applicantPhone",
      process.env.APPLICANT_PHONE || "",
    ),
    applicantLinkedIn: readOptionalString(
      body,
      "applicantLinkedIn",
      process.env.APPLICANT_LINKEDIN || "",
    ),
  };
}

app.get("/health", (_request, response) => {
  response.json({
    ok: true,
    service: "job-application-bot-api",
    timestamp: new Date().toISOString(),
  });
});

app.post("/api/start-bot", (request, response) => {
  let payload;

  try {
    payload = validateStartBotPayload(request.body);
  } catch (error) {
    response.status(400).json({ error: error.message });
    return;
  }

  const jobId = randomUUID();
  createJob(jobId);

  publishJobEvent(jobId, {
    type: "status",
    phase: "queued",
    message: "Bot queued",
  });

  response.status(202).json({
    jobId,
    message: "Bot accepted and starting in the background.",
  });

  void runAutomationBot({
    ...payload,
    onStatus(event) {
      publishJobEvent(jobId, event);
    },
  })
    .then((summary) => {
      publishJobEvent(jobId, {
        type: "complete",
        message: "Automation run completed.",
        summary,
      });
    })
    .catch((error) => {
      publishJobEvent(jobId, {
        type: "failure",
        message: error.message || "Automation run failed.",
      });
    });
});

app.get("/api/jobs/:jobId/events", (request, response) => {
  const jobId = request.params.jobId;
  const snapshot = getJobSnapshot(jobId);

  if (!snapshot) {
    response.status(404).json({ error: "Unknown job id." });
    return;
  }

  response.setHeader("Content-Type", "text/event-stream");
  response.setHeader("Cache-Control", "no-cache, no-transform");
  response.setHeader("Connection", "keep-alive");
  response.setHeader("X-Accel-Buffering", "no");
  response.flushHeaders();

  response.write(`event: snapshot\n`);
  response.write(`data: ${JSON.stringify(snapshot)}\n\n`);

  const unsubscribe = subscribeJob(jobId, (event) => {
    response.write(`event: ${event.type}\n`);
    response.write(`data: ${JSON.stringify(event)}\n\n`);

    if (event.type === "complete" || event.type === "failure") {
      setTimeout(() => response.end(), 250);
    }
  });

  const keepAlive = setInterval(() => {
    response.write(`: keep-alive\n\n`);
  }, 15000);

  request.on("close", () => {
    clearInterval(keepAlive);
    unsubscribe();
    if (!response.writableEnded) {
      response.end();
    }
  });
});

app.use((_request, response) => {
  response.status(404).json({ error: "Route not found." });
});

app.use((error, _request, response, _next) => {
  console.error("[API error]", error.message);
  response.status(500).json({ error: "Internal server error." });
});

const server = app.listen(PORT, () => {
  console.log(`Job application bot API listening on http://localhost:${PORT}`);
});

startJobCleanup();

function shutdown(signal) {
  console.log(`Received ${signal}. Shutting down gracefully...`);
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use.`);
    process.exit(1);
  }

  console.error("[Server error]", error.message);
  process.exit(1);
});
