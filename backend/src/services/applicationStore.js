"use strict";
/**
 * Persistent application tracker.
 *
 * A tiny JSON repository: every mutation is serialized through an
 * in-process promise chain and written atomically (temp file + rename),
 * so a crash mid-write can never corrupt the data file and concurrent
 * requests in this process cannot interleave writes.
 *
 * Data file: APPLICATIONS_DATA_FILE env var, default backend/data/applications.json
 * (git-ignored runtime data; it contains recipient emails and email bodies).
 */
const fsPromises = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { cleanText, isValidEmail, normalizeEmail } = require("./emailUtils");
const { SKILL_DICTIONARY } = require("./matchScorer");

const SKILL_CANONICAL_MAP = new Map();
for (const [canonical, aliases] of Object.entries(SKILL_DICTIONARY)) {
  SKILL_CANONICAL_MAP.set(canonical.toLowerCase(), canonical);
  for (const alias of aliases) {
    SKILL_CANONICAL_MAP.set(alias.toLowerCase(), canonical);
  }
}

const STATUSES = [
  "Draft", "PendingApproval", "Approved", "Sent", "Failed",
  "Replied", "Interview", "Rejected", "Offer", "Discarded",
];
const TONES = ["formal", "concise", "enthusiastic"];
// Statuses that imply the email actually went out at some point.
const SENT_STATUSES = new Set(["Sent", "Replied", "Interview", "Rejected", "Offer"]);
const RESPONSE_STATUSES = new Set(["Replied", "Interview", "Rejected", "Offer"]);
const SUCCESS_STATUSES = new Set(["Interview", "Offer"]);

const DEFAULT_DATA_FILE = path.join(__dirname, "..", "..", "data", "applications.json");

function defaultDataFile() {
  return process.env.APPLICATIONS_DATA_FILE || DEFAULT_DATA_FILE;
}

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}
function notFound(message = "Application not found.") {
  const error = new Error(message);
  error.statusCode = 404;
  return error;
}

function cleanStringList(value, field, maxItems = 50, maxLength = 80) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest(`"${field}" must be an array of strings.`);
  return [...new Set(value.map((v) => cleanText(String(v ?? ""), maxLength)).filter(Boolean))].slice(0, maxItems);
}

function optionalIsoDate(value, field) {
  if (value === undefined || value === null || value === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw badRequest(`"${field}" must be a valid date.`);
  return date.toISOString();
}

/** Validate + normalize a full record (used for create). Throws 400 errors. */
function normalizeApplication(input = {}, { now = new Date() } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw badRequest("Application must be a JSON object.");
  }
  const company = cleanText(input.company, 160);
  const role = cleanText(input.role, 160);
  if (!company && !role) throw badRequest('Either "company" or "role" is required.');

  const recipientEmail = input.recipientEmail ? normalizeEmail(input.recipientEmail) : "";
  if (recipientEmail && !isValidEmail(recipientEmail)) {
    throw badRequest('"recipientEmail" must be a valid email address.');
  }
  const status = input.status === undefined ? "Draft" : input.status;
  if (!STATUSES.includes(status)) {
    throw badRequest(`"status" must be one of: ${STATUSES.join(", ")}.`);
  }
  const tone = input.tone === undefined || input.tone === "" ? "formal" : String(input.tone).toLowerCase();
  if (!TONES.includes(tone)) throw badRequest(`"tone" must be one of: ${TONES.join(", ")}.`);

  let matchScore = null;
  if (input.matchScore !== undefined && input.matchScore !== null && input.matchScore !== "") {
    matchScore = Number(input.matchScore);
    if (!Number.isFinite(matchScore) || matchScore < 0 || matchScore > 100) {
      throw badRequest('"matchScore" must be a number between 0 and 100.');
    }
    matchScore = Math.round(matchScore);
  }
  let attempts = 0;
  if (input.attempts !== undefined) {
    attempts = Number(input.attempts);
    if (!Number.isInteger(attempts) || attempts < 0 || attempts > 100) {
      throw badRequest('"attempts" must be a non-negative integer.');
    }
  }
  const body = typeof input.body === "string" ? input.body.slice(0, 8000) : "";
  const notes = typeof input.notes === "string" ? input.notes.slice(0, 2000) : "";
  const timestamp = now.toISOString();
  return {
    id: typeof input.id === "string" && input.id ? input.id : randomUUID(),
    company,
    role,
    recipientEmail,
    status,
    matchScore,
    matchedSkills: cleanStringList(input.matchedSkills, "matchedSkills"),
    missingSkills: cleanStringList(input.missingSkills, "missingSkills"),
    subject: cleanText(input.subject, 180),
    body,
    tone,
    notes,
    source: cleanText(input.source, 60) || "manual",
    attempts,
    lastError: cleanText(input.lastError, 500),
    createdAt: optionalIsoDate(input.createdAt, "createdAt") || timestamp,
    updatedAt: timestamp,
    sentAt: optionalIsoDate(input.sentAt, "sentAt") || (SENT_STATUSES.has(status) ? timestamp : null),
  };
}

const PATCHABLE_FIELDS = [
  "status", "notes", "subject", "body", "company", "role",
  "recipientEmail", "tone", "matchScore", "matchedSkills", "missingSkills",
  "attempts", "lastError", "sentAt", "source",
];

function csvCell(value) {
  let text = value === null || value === undefined ? "" : String(value);
  // Neutralize spreadsheet formula injection from user/scraped text.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const CSV_COLUMNS = [
  "id", "company", "role", "recipientEmail", "status", "matchScore",
  "matchedSkills", "missingSkills", "subject", "tone", "notes", "source",
  "attempts", "createdAt", "updatedAt", "sentAt",
];

function applicationsToCsv(applications) {
  const rows = [CSV_COLUMNS.join(",")];
  for (const app of applications) {
    rows.push(CSV_COLUMNS.map((col) => {
      const value = Array.isArray(app[col]) ? app[col].join("; ") : app[col];
      return csvCell(value);
    }).join(","));
  }
  return `${rows.join("\r\n")}\r\n`;
}

function utcDayKey(date) {
  return date.toISOString().slice(0, 10);
}

function computeStats(applications, now = new Date()) {
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const app of applications) {
    if (byStatus[app.status] !== undefined) byStatus[app.status] += 1;
  }
  const total = applications.length;
  const sentApps = applications.filter((a) => a.sentAt || SENT_STATUSES.has(a.status));
  const sent = sentApps.length;
  const responses = applications.filter((a) => RESPONSE_STATUSES.has(a.status)).length;
  const successes = applications.filter((a) => SUCCESS_STATUSES.has(a.status)).length;
  const pct = (n) => (sent === 0 ? 0 : Math.round((n / sent) * 1000) / 10);

  const perDay = [];
  for (let offset = 13; offset >= 0; offset -= 1) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset));
    const key = utcDayKey(day);
    perDay.push({
      date: key,
      created: applications.filter((a) => (a.createdAt || "").slice(0, 10) === key).length,
      sent: applications.filter((a) => (a.sentAt || "").slice(0, 10) === key).length,
    });
  }

  const countBy = (values) => {
    const counts = new Map();
    for (const value of values) {
      if (!value) continue;
      counts.set(value, (counts.get(value) || 0) + 1);
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  };

  const countSkills = (values) => {
    const counts = new Map();
    const labels = new Map();
    for (const raw of values) {
      const trimmed = String(raw || "").trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
      if (!labels.has(key)) {
        const canonical = SKILL_CANONICAL_MAP.get(key);
        labels.set(key, canonical || trimmed);
      } else if (!SKILL_CANONICAL_MAP.has(key)) {
        const current = labels.get(key);
        // Prefer mixed/upper casing over all-lowercase when no dictionary entry exists.
        if (current === current.toLowerCase() && trimmed !== trimmed.toLowerCase()) {
          labels.set(key, trimmed);
        }
      }
    }
    return [...counts.entries()]
      .map(([key, count]) => ({ name: labels.get(key), count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  };

  return {
    total,
    byStatus,
    sent,
    responses,
    responseRate: pct(responses),
    successRate: pct(successes),
    perDay,
    topCompanies: countBy(applications.map((a) => a.company)).slice(0, 5),
    topSkills: countSkills(applications.flatMap((a) => a.matchedSkills || [])).slice(0, 10),
  };
}

function createApplicationStore({ filePath = defaultDataFile(), nowFn = () => new Date() } = {}) {
  let chain = Promise.resolve();
  // Serialize every read-modify-write so concurrent requests cannot lose updates.
  function enqueue(operation) {
    const run = chain.then(operation, operation);
    chain = run.catch(() => {});
    return run;
  }

  async function readAll() {
    let raw;
    try {
      raw = await fsPromises.readFile(filePath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error(`Applications data file ${filePath} is not a JSON array.`);
    return parsed;
  }

  async function writeAll(applications) {
    await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    await fsPromises.writeFile(tempPath, `${JSON.stringify(applications, null, 2)}\n`, "utf8");
    await fsPromises.rename(tempPath, filePath); // atomic replace on POSIX + Windows
  }

  async function list({ q = "", status = "", company = "" } = {}) {
    if (status && !STATUSES.includes(status)) {
      throw badRequest(`"status" filter must be one of: ${STATUSES.join(", ")}.`);
    }
    const needle = String(q || "").trim().toLowerCase();
    const companyNeedle = String(company || "").trim().toLowerCase();
    const all = await enqueue(readAll);
    return all
      .filter((app) => !status || app.status === status)
      .filter((app) => !companyNeedle || (app.company || "").toLowerCase().includes(companyNeedle))
      .filter((app) => !needle || [app.company, app.role, app.recipientEmail, app.subject, app.notes, app.status]
        .join(" ").toLowerCase().includes(needle))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  async function get(id) {
    const all = await enqueue(readAll);
    return all.find((app) => app.id === id) || null;
  }

  async function create(input) {
    const record = normalizeApplication(input, { now: nowFn() });
    return enqueue(async () => {
      const all = await readAll();
      all.push(record);
      await writeAll(all);
      return record;
    });
  }

  async function update(id, patch = {}) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw badRequest("Patch must be a JSON object.");
    }
    const keys = Object.keys(patch).filter((k) => PATCHABLE_FIELDS.includes(k));
    if (keys.length === 0) {
      throw badRequest(`No patchable fields supplied. Allowed: ${PATCHABLE_FIELDS.join(", ")}.`);
    }
    return enqueue(async () => {
      const all = await readAll();
      const index = all.findIndex((app) => app.id === id);
      if (index === -1) throw notFound();
      const merged = { ...all[index] };
      for (const key of keys) merged[key] = patch[key];
      // Re-validate the whole record; preserve identity + creation time.
      const validated = normalizeApplication(
        { ...merged, id: all[index].id, createdAt: all[index].createdAt },
        { now: nowFn() },
      );
      // Moving into a sent-ish status without an explicit sentAt stamps it now;
      // normalizeApplication already does that when sentAt is empty.
      if (patch.sentAt === null) validated.sentAt = SENT_STATUSES.has(validated.status) ? validated.sentAt : null;
      all[index] = validated;
      await writeAll(all);
      return validated;
    });
  }

  async function remove(id) {
    return enqueue(async () => {
      const all = await readAll();
      const next = all.filter((app) => app.id !== id);
      if (next.length === all.length) throw notFound();
      await writeAll(next);
      return true;
    });
  }

  async function stats(now = nowFn()) {
    return computeStats(await enqueue(readAll), now);
  }

  async function exportCsv(filters = {}) {
    return applicationsToCsv(await list(filters));
  }

  /** Duplicate = same recipient and (same role or same company), already Sent/PendingApproval. */
  async function findDuplicate({ recipientEmail, role = "", company = "" } = {}) {
    const email = normalizeEmail(recipientEmail);
    if (!email) return null;
    const roleKey = cleanText(role, 160).toLowerCase();
    const companyKey = cleanText(company, 160).toLowerCase();
    const all = await enqueue(readAll);
    return all.find((app) => {
      if (normalizeEmail(app.recipientEmail) !== email) return false;
      if (app.status !== "Sent" && app.status !== "PendingApproval") return false;
      const sameRole = roleKey && (app.role || "").toLowerCase() === roleKey;
      const sameCompany = companyKey && (app.company || "").toLowerCase() === companyKey;
      // With neither role nor company to compare, same recipient alone is a duplicate.
      return sameRole || sameCompany || (!roleKey && !companyKey);
    }) || null;
  }

  async function countSentOn(day = nowFn()) {
    const key = utcDayKey(day);
    const all = await enqueue(readAll);
    return all.filter((app) => (app.sentAt || "").slice(0, 10) === key
      && (SENT_STATUSES.has(app.status) || app.sentAt)).length;
  }

  return {
    filePath, list, get, create, update, remove, stats, exportCsv,
    findDuplicate, countSentOn,
  };
}

let sharedStore = null;
function defaultApplicationStore() {
  if (!sharedStore) sharedStore = createApplicationStore();
  return sharedStore;
}

module.exports = {
  STATUSES, TONES, SENT_STATUSES, DEFAULT_DATA_FILE,
  createApplicationStore, defaultApplicationStore, normalizeApplication,
  computeStats, applicationsToCsv, csvCell,
};
