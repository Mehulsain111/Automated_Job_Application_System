const fs = require("node:fs");
const fsPromises = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const RESUME_UPLOAD_DIR =
  process.env.RESUME_UPLOAD_DIR ||
  path.join(__dirname, "..", "..", "uploads", "resumes");
const MAX_RESUME_BYTES = 5 * 1024 * 1024;
const RESUME_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

// Extension and MIME type must agree with each other AND with the file's
// magic bytes, so a renamed executable/script cannot pass as a resume.
const ALLOWED_TYPES = {
  ".pdf": { mime: "application/pdf", magic: [Buffer.from("%PDF-")] },
  ".doc": {
    mime: "application/msword",
    magic: [Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
  },
  ".docx": {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    magic: [Buffer.from([0x50, 0x4b, 0x03, 0x04])], // ZIP container
  },
};
const RESUME_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STORED_NAME_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(pdf|doc|docx)$/i;

function hasValidMagic(buffer, extension) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  return ALLOWED_TYPES[extension].magic.some(
    (signature) =>
      buffer.length >= signature.length &&
      buffer.subarray(0, signature.length).equals(signature),
  );
}

function isAllowedResume(file) {
  if (!file || !Buffer.isBuffer(file.buffer)) return false;
  if (file.buffer.length === 0 || file.buffer.length > MAX_RESUME_BYTES) return false;
  const extension = path.extname(file.originalname || "").toLowerCase();
  const type = ALLOWED_TYPES[extension];
  if (!type || type.mime !== file.mimetype) return false;
  return hasValidMagic(file.buffer, extension);
}

async function saveResume(file, uploadDir = RESUME_UPLOAD_DIR) {
  if (!isAllowedResume(file)) {
    throw new Error("Resume must be a valid PDF, DOC, or DOCX file (max 5MB).");
  }
  await fsPromises.mkdir(uploadDir, { recursive: true });
  const extension = path.extname(file.originalname).toLowerCase();
  const resumeId = randomUUID();
  const storedPath = path.join(uploadDir, `${resumeId}${extension}`);
  await fsPromises.writeFile(storedPath, file.buffer, { flag: "wx" });
  return {
    resumeId,
    fileName: path.basename(file.originalname),
    storedPath,
    sizeBytes: file.buffer.length,
    uploadedAt: new Date().toISOString(),
  };
}

function resolveResumePath(resumeId, uploadDir = RESUME_UPLOAD_DIR) {
  if (!resumeId || !RESUME_ID_PATTERN.test(resumeId)) return null;
  let entries;
  try {
    entries = fs.readdirSync(uploadDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  // Exact "<uuid>.<ext>" match only — a prefix match would also accept
  // files such as "<uuid>-anything.pdf" planted in the upload directory.
  const match = entries.find((entry) => {
    if (!entry.isFile()) return false;
    const parsed = STORED_NAME_PATTERN.exec(entry.name);
    return parsed && parsed[1].toLowerCase() === resumeId.toLowerCase();
  });
  return match ? path.join(uploadDir, match.name) : null;
}

function pruneExpiredResumes(uploadDir = RESUME_UPLOAD_DIR, nowMs = Date.now()) {
  let entries;
  try {
    entries = fs.readdirSync(uploadDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error(`[resumeStore] cleanup failed: ${error.message}`);
    }
    return 0;
  }
  const cutoff = nowMs - RESUME_TTL_MS;
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = path.join(uploadDir, entry.name);
    try {
      if (fs.statSync(filePath).mtimeMs < cutoff) {
        fs.unlinkSync(filePath);
        removed += 1;
      }
    } catch (error) {
      console.error(`[resumeStore] failed to prune ${entry.name}: ${error.message}`);
    }
  }
  return removed;
}

function startResumeCleanup() {
  const timer = setInterval(() => pruneExpiredResumes(), CLEANUP_INTERVAL_MS);
  timer.unref();
  return timer;
}

module.exports = {
  RESUME_UPLOAD_DIR,
  MAX_RESUME_BYTES,
  isAllowedResume,
  saveResume,
  resolveResumePath,
  pruneExpiredResumes,
  startResumeCleanup,
};
