const fs = require("node:fs");
const fsPromises = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const RESUME_UPLOAD_DIR =
  process.env.RESUME_UPLOAD_DIR ||
  path.join(__dirname, "..", "..", "uploads", "resumes");

const MAX_RESUME_BYTES = 5 * 1024 * 1024; // 5 MB
const RESUME_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

const ALLOWED_EXTENSIONS = new Set([".pdf", ".doc", ".docx"]);
const ALLOWED_MIME_TYPES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

// A resumeId is always a fresh randomUUID(), so this pattern is only used to
// validate ids coming back from the client before they touch the filesystem.
const RESUME_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ensureUploadDir() {
  await fsPromises.mkdir(RESUME_UPLOAD_DIR, { recursive: true });
}

function isAllowedResume(file) {
  if (!file) {
    return false;
  }

  const extension = path.extname(file.originalname || "").toLowerCase();
  return (
    ALLOWED_EXTENSIONS.has(extension) &&
    ALLOWED_MIME_TYPES.has(file.mimetype)
  );
}

async function saveResume(file) {
  await ensureUploadDir();

  const extension =
    path.extname(file.originalname || "").toLowerCase() || ".pdf";
  const resumeId = randomUUID();
  const storedFileName = `${resumeId}${extension}`;
  const storedPath = path.join(RESUME_UPLOAD_DIR, storedFileName);

  await fsPromises.writeFile(storedPath, file.buffer);

  return {
    resumeId,
    fileName: file.originalname,
    storedPath,
    sizeBytes: file.buffer.length,
    uploadedAt: new Date().toISOString(),
  };
}

function resolveResumePath(resumeId) {
  if (!resumeId || !RESUME_ID_PATTERN.test(resumeId)) {
    return null;
  }

  let entries;
  try {
    entries = fs.readdirSync(RESUME_UPLOAD_DIR, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  }

  const match = entries.find(
    (entry) => entry.isFile() && entry.name.startsWith(resumeId),
  );

  return match ? path.join(RESUME_UPLOAD_DIR, match.name) : null;
}

function pruneExpiredResumes() {
  let entries;
  try {
    entries = fs.readdirSync(RESUME_UPLOAD_DIR, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return;
    }

    console.error(`[resumeStore] cleanup failed: ${error.message}`);
    return;
  }

  const cutoff = Date.now() - RESUME_TTL_MS;

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }

    const filePath = path.join(RESUME_UPLOAD_DIR, entry.name);

    try {
      const stats = fs.statSync(filePath);
      if (stats.mtimeMs < cutoff) {
        fs.unlinkSync(filePath);
      }
    } catch (error) {
      console.error(
        `[resumeStore] failed to prune ${entry.name}: ${error.message}`,
      );
    }
  }
}

function startResumeCleanup() {
  const timer = setInterval(pruneExpiredResumes, CLEANUP_INTERVAL_MS);
  timer.unref();
  return timer;
}

module.exports = {
  RESUME_UPLOAD_DIR,
  MAX_RESUME_BYTES,
  isAllowedResume,
  saveResume,
  resolveResumePath,
  startResumeCleanup,
};
