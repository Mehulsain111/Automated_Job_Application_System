const fs = require("node:fs");
const fsPromises = require("node:fs/promises");
const path = require("node:path");
const nodemailer = require("nodemailer");
const puppeteer = require("puppeteer");

const {
  collectEmails,
  dedupeRecipients,
  isPlaceholderEmail,
  normalizeEmail,
  cleanText,
} = require("./emailUtils");
const { generateEmailDraft, normalizeTone } = require("./emailDraft");
const { defaultApplicationStore } = require("./applicationStore");
const { scoreMatch } = require("./matchScorer");
const { defaultSendQueue } = require("./sendQueue");

/** Accept blocklist as an array or a comma/semicolon/newline separated string. */
function normalizeBlocklist(blocklist) {
  const raw = Array.isArray(blocklist)
    ? blocklist
    : typeof blocklist === "string"
      ? blocklist.split(/[,;\n]+/)
      : [];
  return [...new Set(raw.map((entry) => String(entry || "").trim().toLowerCase()).filter(Boolean))].slice(0, 200);
}

/**
 * A blocklist entry blocks a recipient when it is:
 *  - the exact email address, or
 *  - a domain ("acme.com" or "@acme.com") matching the email domain (incl. subdomains), or
 *  - a company name matching the recipient's company (exact or substring).
 */
function isBlockedRecipient(recipient, blocklist) {
  const email = normalizeEmail(recipient?.email);
  const domain = email.split("@")[1] || "";
  const company = cleanText(recipient?.company, 160).toLowerCase();
  return normalizeBlocklist(blocklist).some((entry) => {
    if (entry === email) return true;
    const entryDomain = entry.startsWith("@") ? entry.slice(1) : entry;
    if (!entry.includes("@") && entryDomain.includes(".") && !entryDomain.includes(" ")) {
      if (domain === entryDomain || domain.endsWith(`.${entryDomain}`)) return true;
    }
    return Boolean(company) && (company === entry || company.includes(entry));
  });
}

function parseNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function truthy(value) {
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

const DEFAULT_RECIPIENTS_FILE = path.join(
  __dirname,
  "..",
  "..",
  "data",
  "recipients.json",
);
const DEFAULT_RESUME_FILE = path.join(
  __dirname,
  "..",
  "..",
  "assets",
  "resume.pdf",
);
const DEFAULT_LOGIN_DEBUG_DIR = path.join(
  __dirname,
  "..",
  "..",
  "debug",
  "linkedin-login",
);

const LOGIN_EMAIL_SELECTORS = [
  "#username",
  "#session_key",
  'input[name="session_key"]',
  'input[name="email"]',
  'input[type="email"]',
  'input[autocomplete="username"]',
  'input[autocomplete="email"]',
];

const LOGIN_PASSWORD_SELECTORS = [
  "#password",
  "#session_password",
  'input[name="session_password"]',
  'input[type="password"]',
  'input[autocomplete="current-password"]',
];

const LOGIN_SUBMIT_SELECTORS = [
  'button[type="submit"]',
  'input[type="submit"]',
  'button[aria-label*="Sign in"]',
  'button[aria-label*="Log in"]',
  'button[aria-label*="Login"]',
];

const RESUME_MIME_TYPES = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

function sanitizeForFileName(value) {
  return String(value || "")
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "");
}

function buildResumeAttachment(resumeFilePath, applicantName) {
  const extension = path.extname(resumeFilePath).toLowerCase() || ".pdf";
  const safeName = sanitizeForFileName(applicantName) || "Applicant";

  return {
    filename: `${safeName}_Resume${extension}`,
    contentType: RESUME_MIME_TYPES[extension] || "application/octet-stream",
  };
}

async function ensureParentDir(filePath) {
  await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
}

async function loadRecipients(filePath) {
  try {
    const raw = await fsPromises.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? dedupeRecipients(parsed) : [];
  } catch (error) {
    if (error.code === "ENOENT") {
      return [];
    }

    throw new Error(`Unable to read recipients file: ${error.message}`);
  }
}

async function saveRecipients(filePath, recipients) {
  await ensureParentDir(filePath);
  // Atomic replace: a crash mid-write must not corrupt recipients.json.
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsPromises.writeFile(tempPath, JSON.stringify(recipients, null, 2));
  await fsPromises.rename(tempPath, filePath);
}

const EXCLUDED_EMAIL_DOMAINS = ["linkedin.com", "sentry.io"];
function filterFoundEmails(emails, ownEmails = []) {
  const own = new Set(ownEmails.map(normalizeEmail).filter(Boolean));
  return (emails || []).filter((email) => {
    const normalized = normalizeEmail(email);
    const domain = normalized.split("@")[1] || "";
    if (own.has(normalized) || isPlaceholderEmail(normalized)) return false;
    // Match on the domain, not a substring: hr@linkedin-jobs.example is a
    // legitimate recruiter address, noreply@linkedin.com is not.
    return !EXCLUDED_EMAIL_DOMAINS.some(
      (excluded) => domain === excluded || domain.endsWith(`.${excluded}`),
    );
  });
}

function sanitizeHeaderValue(value, fallback = "") {
  return cleanText(value, 180).replace(/["\\]/g, "") || fallback;
}

function buildSearchUrl(targetJobTitle) {
  const keywords = encodeURIComponent(targetJobTitle.trim());
  return `https://www.linkedin.com/search/results/content/?datePosted=%22past-24h%22&keywords=${keywords}`;
}

function buildBrowserLaunchOptions(headless) {
  return {
    headless,
    defaultViewport: { width: 1440, height: 900 },
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  };
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findFirstVisibleSelector(page, selectors, timeoutMs) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const found = await page
        .evaluate((candidateSelector) => {
          const elements = Array.from(
            document.querySelectorAll(candidateSelector),
          );

          if (elements.length === 0) {
            return null;
          }

          const visibleElement = elements.find((element) => {
            const style = window.getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return (
              style.visibility !== "hidden" &&
              style.display !== "none" &&
              rect.width > 0 &&
              rect.height > 0
            );
          });

          return visibleElement ? candidateSelector : null;
        }, selector)
        .catch(() => null);

      if (found) {
        return selector;
      }
    }

    await sleep(250);
  }

  return null;
}

async function captureLoginDiagnostics(page, reason) {
  const debugDir =
    process.env.LINKEDIN_DEBUG_DIR || DEFAULT_LOGIN_DEBUG_DIR;
  await fsPromises.mkdir(debugDir, { recursive: true });

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const baseName = `linkedin-login-${timestamp}`;
  const screenshotPath = path.join(debugDir, `${baseName}.png`);
  const metadataPath = path.join(debugDir, `${baseName}.json`);

  const pageUrl = page ? page.url() : "";
  const pageTitle = page
    ? await page.title().catch(() => "")
    : "";

  if (page) {
    await page.screenshot({
      path: screenshotPath,
      fullPage: true,
    }).catch(() => null);
  }

  const metadata = {
    reason,
    pageUrl,
    pageTitle,
    screenshotPath,
    capturedAt: new Date().toISOString(),
  };

  await fsPromises.writeFile(
    metadataPath,
    JSON.stringify(metadata, null, 2),
  );

  console.error(`[LinkedIn login] ${reason}`);
  console.error(`[LinkedIn login] URL: ${pageUrl || "(unavailable)"}`);
  console.error(`[LinkedIn login] Title: ${pageTitle || "(unavailable)"}`);
  console.error(`[LinkedIn login] Screenshot: ${screenshotPath}`);

  return metadata;
}

async function loginToLinkedIn(page, linkedinEmail, linkedinPassword, timeoutMs) {
  await page.goto("https://www.linkedin.com/login", {
    waitUntil: "domcontentloaded",
  });

  const emailSelector = await findFirstVisibleSelector(
    page,
    LOGIN_EMAIL_SELECTORS,
    timeoutMs,
  );

  if (!emailSelector) {
    const diagnostics = await captureLoginDiagnostics(
      page,
      "Login email field not found",
    );
    throw new Error(
      `LinkedIn login form was not found. URL: ${diagnostics.pageUrl || "(unavailable)"} | Title: ${diagnostics.pageTitle || "(unavailable)"} | Screenshot: ${diagnostics.screenshotPath}`,
    );
  }

  let passwordSelector = await findFirstVisibleSelector(
    page,
    LOGIN_PASSWORD_SELECTORS,
    Math.min(timeoutMs, 10000),
  );
  let emailTyped = false;

  if (!passwordSelector) {
    const nextButtonSelector = await findFirstVisibleSelector(
      page,
      LOGIN_SUBMIT_SELECTORS,
      Math.min(timeoutMs, 10000),
    );

    if (nextButtonSelector) {
      await page.type(emailSelector, linkedinEmail, { delay: 20 });
      await Promise.all([
        page
          .waitForNavigation({
            waitUntil: "domcontentloaded",
            timeout: timeoutMs,
          })
          .catch(() => null),
        page.click(nextButtonSelector).catch(() => null),
      ]);
      emailTyped = true;

      passwordSelector = await findFirstVisibleSelector(
        page,
        LOGIN_PASSWORD_SELECTORS,
        Math.min(timeoutMs, 10000),
      );
    }
  }

  if (!passwordSelector) {
    const diagnostics = await captureLoginDiagnostics(
      page,
      "Login password field not found",
    );
    throw new Error(
      `LinkedIn password field was not found. URL: ${diagnostics.pageUrl || "(unavailable)"} | Title: ${diagnostics.pageTitle || "(unavailable)"} | Screenshot: ${diagnostics.screenshotPath}`,
    );
  }

  if (!emailTyped) {
    await page.type(emailSelector, linkedinEmail, { delay: 20 });
  }
  await page.type(passwordSelector, linkedinPassword, { delay: 20 });

  const submitSelector =
    (await findFirstVisibleSelector(
      page,
      LOGIN_SUBMIT_SELECTORS,
      Math.min(timeoutMs, 10000),
    )) || 'button[type="submit"]';

  await Promise.all([
    page
      .waitForNavigation({
        waitUntil: "domcontentloaded",
        timeout: timeoutMs,
      })
      .catch(() => null),
    page.click(submitSelector).catch(() => null),
  ]);

  await sleep(2000);

  const currentUrl = page.url();
  if (currentUrl.includes("/login") || currentUrl.includes("/checkpoint/")) {
    const diagnostics = await captureLoginDiagnostics(
      page,
      "LinkedIn login did not complete after submit",
    );
    throw new Error(
      `LinkedIn login did not complete. URL: ${diagnostics.pageUrl || currentUrl} | Title: ${diagnostics.pageTitle || "(unavailable)"} | Screenshot: ${diagnostics.screenshotPath}. Check credentials, captcha, or account verification prompts.`,
    );
  }
}

async function scrapeLinkedInEmails({
  linkedinEmail,
  linkedinPassword,
  targetJobTitle,
  recipientsFilePath = DEFAULT_RECIPIENTS_FILE,
  loginTimeoutMs = parseNumber(process.env.LINKEDIN_LOGIN_TIMEOUT_MS, 30000),
  resultsWaitMs = parseNumber(process.env.LINKEDIN_RESULTS_WAIT_MS, 3000),
  headless =
    process.env.PUPPETEER_HEADLESS === undefined
      ? true
      : truthy(process.env.PUPPETEER_HEADLESS),
  onStatus = () => {},
}) {
  const searchUrl = buildSearchUrl(targetJobTitle);
  let browser;

  try {
    onStatus({
      type: "status",
      phase: "scraping",
      message: `Opening LinkedIn search for "${targetJobTitle}"`,
    });

    browser = await puppeteer.launch(buildBrowserLaunchOptions(headless));
    const page = await browser.newPage();
    page.setDefaultTimeout(loginTimeoutMs);

    onStatus({
      type: "status",
      phase: "scraping",
      message: "Logging into LinkedIn...",
    });
    await loginToLinkedIn(page, linkedinEmail, linkedinPassword, loginTimeoutMs);

    onStatus({
      type: "status",
      phase: "scraping",
      message: "Scanning recent LinkedIn posts for recruiter emails...",
    });
    await page.goto(searchUrl, { waitUntil: "domcontentloaded" });
    await sleep(resultsWaitMs);

    for (let index = 0; index < 2; index += 1) {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await sleep(1500);
    }

    await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll("button"));
      buttons.forEach((button) => {
        if ((button.innerText || "").toLowerCase().includes("see more")) {
          button.click();
        }
      });
    });

    await sleep(1000);

    const pageText = await page.evaluate(() => document.body.innerText || "");
    const foundEmails = filterFoundEmails(collectEmails(pageText), [
      linkedinEmail,
    ]);

    const existingRecipients = await loadRecipients(recipientsFilePath);
    const existingEmails = new Set(
      existingRecipients.map((recipient) => recipient.email),
    );

    let addedCount = 0;
    for (const email of foundEmails) {
      if (existingEmails.has(email)) {
        continue;
      }

      existingRecipients.push({
        email,
        name: "",
        company: "",
        postContext: "",
        status: "pending",
      });
      existingEmails.add(email);
      addedCount += 1;
    }

    if (addedCount > 0) {
      await saveRecipients(recipientsFilePath, existingRecipients);
    }

    return {
      searchUrl,
      foundCount: foundEmails.length,
      addedCount,
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => null);
    }
  }
}

function validatePreflight({
  resumeFilePath,
  gmailAddress,
  gmailAppPassword,
  requireResume = true,
  requireGmail = true,
}) {
  if (requireResume && !fs.existsSync(resumeFilePath)) {
    throw new Error(
      `Resume file not found at ${resumeFilePath}. Place your PDF at backend/assets/resume.pdf before starting.`,
    );
  }

  if (requireGmail && (!gmailAddress || !gmailAppPassword)) {
    throw new Error(
      "Gmail address and app password are required before sending applications.",
    );
  }

  // OPENAI_API_KEY is optional: emailDraft falls back to a template draft.
  return { openAiConfigured: Boolean(process.env.OPENAI_API_KEY) };
}

async function sendJobApplications({
  targetJobTitle,
  coreSkills,
  gmailAddress,
  gmailAppPassword,
  applicantName = process.env.APPLICANT_NAME || "Applicant",
  applicantPhone = process.env.APPLICANT_PHONE || "",
  applicantLinkedIn = process.env.APPLICANT_LINKEDIN || "",
  openaiModel = process.env.OPENAI_MODEL || "gpt-4o-mini",
  recipientsFilePath = DEFAULT_RECIPIENTS_FILE,
  resumeFilePath = DEFAULT_RESUME_FILE,
  delayBetweenEmailsMs,
  delayMs,
  tone = "formal",
  requireApproval = false,
  dryRun = false,
  dailyLimit,
  blocklist = [],
  jobDescription = "",
  resumeText = "",
  onStatus = () => {},
  createTransporter = (options) => nodemailer.createTransport(options),
  draftGenerator = generateEmailDraft,
  applicationStore, // injectable for tests; null disables tracker recording
  sendQueue = defaultSendQueue(),
  sleepFn = sleep,
}) {
  const approvalMode = Boolean(requireApproval || dryRun);
  const safeTone = normalizeTone(tone) || "formal";
  const effectiveDelayMs = delayMs !== undefined
    ? parseNumber(delayMs, 5000)
    : delayBetweenEmailsMs !== undefined
      ? parseNumber(delayBetweenEmailsMs, 5000)
      : parseNumber(process.env.DELAY_BETWEEN_EMAILS_MS, 5000);
  const limit = dailyLimit === undefined || dailyLimit === null
    ? null
    : Math.min(200, Math.max(1, Math.floor(Number(dailyLimit)) || 1));
  const blocked = normalizeBlocklist(blocklist);
  const store = applicationStore === undefined ? defaultApplicationStore() : applicationStore;

  const preflight = validatePreflight({
    resumeFilePath, gmailAddress, gmailAppPassword,
    // Drafts awaiting human approval need neither Gmail nor a resume yet.
    requireResume: !approvalMode,
    requireGmail: !approvalMode,
  });
  if (!preflight.openAiConfigured) {
    onStatus({
      type: "status",
      phase: "drafting",
      message:
        "OPENAI_API_KEY is not set; using the built-in template email draft.",
    });
  }
  if (approvalMode) {
    onStatus({
      type: "status", phase: "approval",
      message: "Human-in-the-loop mode: drafts will be stored as PendingApproval and NOT sent.",
    });
  }

  const allRecipients = await loadRecipients(recipientsFilePath);
  const pendingRecipients = allRecipients.filter(
    (recipient) =>
      recipient.status !== "sent" &&
      !isPlaceholderEmail(recipient.email) &&
      Boolean(recipient.email),
  );

  const stats = {
    processedCount: 0,
    sentCount: 0,
    failedCount: 0,
    skippedCount: 0,
    pendingApprovalCount: 0,
  };
  const counters = () => ({
    emailsFound: pendingRecipients.length,
    emailsSent: stats.sentCount,
    emailsFailed: stats.failedCount,
    emailsSkipped: stats.skippedCount,
    draftsPendingApproval: stats.pendingApprovalCount,
  });

  if (pendingRecipients.length === 0) {
    onStatus({
      type: "status", phase: "sending",
      message: "No pending recipients to email.",
      counters: counters(),
    });
    return stats;
  }

  // Daily cap counts what was already sent today (tracker) plus this run.
  let sentTodayBeforeRun = 0;
  if (limit !== null && store) {
    sentTodayBeforeRun = await store.countSentOn().catch((error) => {
      console.error(`[botRunner] could not count today's sends: ${error.message}`);
      return 0;
    });
  }

  let transporter = null;
  if (!approvalMode) {
    transporter = createTransporter({
      service: "gmail",
      auth: { user: gmailAddress, pass: gmailAppPassword },
    });
    try {
      await transporter.verify();
    } catch (error) {
      throw new Error(
        `Gmail authentication failed. Verify your address and app password. ${error.message}`,
      );
    }
  }

  const resumeAttachment = buildResumeAttachment(resumeFilePath, applicantName);

  async function recordApplication(fields) {
    if (!store) return null;
    try {
      return await store.create({ source: "bot", tone: safeTone, ...fields });
    } catch (error) {
      console.error(`[botRunner] could not record application: ${error.message}`);
      return null;
    }
  }
  async function updateApplication(id, patch) {
    if (!store || !id) return null;
    try {
      return await store.update(id, patch);
    } catch (error) {
      console.error(`[botRunner] could not update application ${id}: ${error.message}`);
      return null;
    }
  }

  try {
    for (const [index, recipient] of pendingRecipients.entries()) {
      stats.processedCount += 1;

      // --- Safety gate 1: blocklist -------------------------------------
      if (isBlockedRecipient(recipient, blocked)) {
        stats.skippedCount += 1;
        onStatus({
          type: "status", phase: "safety", severity: "warning",
          message: `Skipped ${recipient.email}: matches the blocklist.`,
          counters: counters(),
        });
        continue;
      }

      // --- Safety gate 2: duplicate detection ---------------------------
      if (store) {
        const duplicate = await store.findDuplicate({
          recipientEmail: recipient.email, role: targetJobTitle, company: recipient.company,
        }).catch(() => null);
        if (duplicate) {
          stats.skippedCount += 1;
          onStatus({
            type: "status", phase: "safety", severity: "warning",
            message: `Skipped duplicate for ${recipient.email} (${targetJobTitle}${recipient.company ? ` at ${recipient.company}` : ""}): already ${duplicate.status} in the tracker.`,
            counters: counters(),
          });
          continue;
        }
      }

      // --- Safety gate 3: daily limit -----------------------------------
      if (limit !== null) {
        const usedToday = approvalMode
          ? stats.pendingApprovalCount
          : sentTodayBeforeRun + stats.sentCount;
        if (usedToday >= limit) {
          const remaining = pendingRecipients.length - index;
          stats.skippedCount += remaining;
          stats.processedCount += remaining - 1;
          onStatus({
            type: "status", phase: "safety", severity: "warning",
            message: `Daily limit of ${limit} reached (${sentTodayBeforeRun} sent earlier today, ${stats.sentCount} sent this run). Skipping ${remaining} remaining recipient(s).`,
            counters: counters(),
          });
          break;
        }
      }

      onStatus({
        type: "status", phase: "drafting",
        message: `Generating personalized email for ${recipient.email}`,
        counters: counters(),
      });

      // Match score when we have a job description / post context to score against.
      const effectiveJobDescription = jobDescription || recipient.postContext || "";
      const match = effectiveJobDescription
        ? scoreMatch({ resumeText, coreSkills, jobDescription: effectiveJobDescription, jobTitle: targetJobTitle })
        : null;

      let application = null;
      try {
        const draft = await draftGenerator({
          targetJobTitle, coreSkills, recipient,
          applicantName, applicantPhone, applicantLinkedIn,
          openaiModel, tone: safeTone, jobDescription: effectiveJobDescription,
        });
        const baseRecord = {
          company: recipient.company || "",
          role: targetJobTitle,
          recipientEmail: recipient.email,
          subject: draft.subject,
          body: draft.body,
          matchScore: match ? match.score : null,
          matchedSkills: match ? match.matchedSkills : [],
          missingSkills: match ? match.missingSkills : [],
        };

        if (approvalMode) {
          application = await recordApplication({ ...baseRecord, status: "PendingApproval" });
          stats.pendingApprovalCount += 1;
          onStatus({
            type: "status", phase: "approval",
            message: `Draft for ${recipient.email} stored as PendingApproval (not sent). Review it in the Draft Approval panel.`,
            counters: counters(),
          });
        } else {
          application = await recordApplication({ ...baseRecord, status: "Draft" });
          onStatus({
            type: "status", phase: "sending",
            message: `Sending application to ${recipient.email}`,
          });
          const { attempts } = await sendQueue.enqueue(() => transporter.sendMail({
            from: `"${sanitizeHeaderValue(applicantName, "Applicant")}" <${gmailAddress}>`,
            to: recipient.email,
            subject: sanitizeHeaderValue(draft.subject, `Application for ${targetJobTitle}`),
            text: draft.body,
            attachments: [{ ...resumeAttachment, path: resumeFilePath }],
          }));
          stats.sentCount += 1;
          recipient.status = "sent";
          await saveRecipients(recipientsFilePath, allRecipients).catch((e) =>
            console.error(`[botRunner] could not persist recipients: ${e.message}`),
          );
          if (application) {
            await updateApplication(application.id, {
              status: "Sent", attempts, lastError: "", sentAt: new Date().toISOString(),
            });
          }
          onStatus({
            type: "status", phase: "sending",
            message: `Email sent to ${recipient.email}`,
            counters: counters(),
          });
        }
      } catch (error) {
        stats.failedCount += 1;
        if (!approvalMode) {
          recipient.status = "failed";
          await saveRecipients(recipientsFilePath, allRecipients).catch((e) =>
            console.error(`[botRunner] could not persist recipients: ${e.message}`),
          );
        }
        if (application) {
          await updateApplication(application.id, {
            status: "Failed",
            attempts: error.attempts || application.attempts || 1,
            lastError: error.message || "Send failed.",
          });
        } else if (!approvalMode) {
          // Draft generation itself failed: still record the attempt.
          await recordApplication({
            company: recipient.company || "", role: targetJobTitle,
            recipientEmail: recipient.email, status: "Failed",
            matchScore: match ? match.score : null,
            matchedSkills: match ? match.matchedSkills : [],
            missingSkills: match ? match.missingSkills : [],
            attempts: error.attempts || 0, lastError: error.message || "Failed.",
          });
        }
        onStatus({
          type: "status", phase: "sending", severity: "error",
          message: `Failed to ${approvalMode ? "draft for" : "send to"} ${recipient.email}: ${error.message}`,
          counters: counters(),
        });
      }

      if (index < pendingRecipients.length - 1 && effectiveDelayMs > 0) {
        await sleepFn(effectiveDelayMs);
      }
    }
  } finally {
    if (transporter && typeof transporter.close === "function") transporter.close();
  }
  return stats;
}

async function runAutomationBot({
  targetJobTitle,
  coreSkills,
  linkedinEmail,
  linkedinPassword,
  gmailAddress,
  gmailAppPassword,
  applicantName = process.env.APPLICANT_NAME || "Applicant",
  applicantPhone = process.env.APPLICANT_PHONE || "",
  applicantLinkedIn = process.env.APPLICANT_LINKEDIN || "",
  recipientsFilePath = DEFAULT_RECIPIENTS_FILE,
  resumeFilePath = DEFAULT_RESUME_FILE,
  openaiModel = process.env.OPENAI_MODEL || "gpt-4o-mini",
  tone = "formal",
  requireApproval = false,
  dryRun = false,
  dailyLimit,
  blocklist = [],
  delayMs,
  applicationStore,
  sendQueue,
  onStatus = () => {},
}) {
  const approvalMode = Boolean(requireApproval || dryRun);
  validatePreflight({
    resumeFilePath, gmailAddress, gmailAppPassword,
    requireResume: !approvalMode, requireGmail: !approvalMode,
  });

  onStatus({
    type: "status",
    phase: "starting",
    message: "Bot started",
  });

  const scrapeResult = await scrapeLinkedInEmails({
    linkedinEmail,
    linkedinPassword,
    targetJobTitle,
    recipientsFilePath,
    onStatus,
  });

  onStatus({
    type: "status",
    phase: "sending",
    message: `Scraping complete. ${scrapeResult.addedCount} new email(s) saved.`,
    counters: {
      emailsFound: scrapeResult.foundCount,
    },
  });

  const sendStats = await sendJobApplications({
    targetJobTitle,
    coreSkills,
    gmailAddress,
    gmailAppPassword,
    applicantName,
    applicantPhone,
    applicantLinkedIn,
    openaiModel,
    recipientsFilePath,
    resumeFilePath,
    tone,
    requireApproval,
    dryRun,
    dailyLimit,
    blocklist,
    delayMs,
    applicationStore,
    sendQueue,
    onStatus,
  });

  return {
    searchUrl: scrapeResult.searchUrl,
    emailsFound: scrapeResult.foundCount,
    newEmailsSaved: scrapeResult.addedCount,
    emailsProcessed: sendStats.processedCount,
    emailsSent: sendStats.sentCount,
    emailsFailed: sendStats.failedCount,
    emailsSkipped: sendStats.skippedCount,
    draftsPendingApproval: sendStats.pendingApprovalCount,
    requireApproval: approvalMode,
  };
}

module.exports = {
  runAutomationBot,
  sendJobApplications,
  scrapeLinkedInEmails,
  buildSearchUrl,
  buildResumeAttachment,
  loadRecipients,
  saveRecipients,
  validatePreflight,
  filterFoundEmails,
  sanitizeHeaderValue,
  normalizeBlocklist,
  isBlockedRecipient,
};
