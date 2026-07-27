const fs = require("node:fs");
const fsPromises = require("node:fs/promises");
const path = require("node:path");
const nodemailer = require("nodemailer");
const puppeteer = require("puppeteer");

const {
  collectEmails,
  dedupeRecipients,
  isPlaceholderEmail,
} = require("./emailUtils");
const { generateEmailDraft } = require("./emailDraft");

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
  await fsPromises.writeFile(filePath, JSON.stringify(recipients, null, 2));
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
      await Promise.all([
        page
          .waitForNavigation({
            waitUntil: "domcontentloaded",
            timeout: timeoutMs,
          })
          .catch(() => null),
        page.type(emailSelector, linkedinEmail, { delay: 20 }),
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
    const foundEmails = collectEmails(pageText).filter(
      (email) => !email.includes("linkedin") && !email.includes("sentry"),
    );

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
      await browser.close();
    }
  }
}

function validatePreflight({
  resumeFilePath,
  gmailAddress,
  gmailAppPassword,
}) {
  if (!fs.existsSync(resumeFilePath)) {
    throw new Error(
      `Resume file not found at ${resumeFilePath}. Place your PDF at backend/assets/resume.pdf before starting.`,
    );
  }

  if (!gmailAddress || !gmailAppPassword) {
    throw new Error(
      "Gmail address and app password are required before sending applications.",
    );
  }

  if (!process.env.OPENAI_API_KEY) {
    throw new Error(
      "OPENAI_API_KEY is not set on the backend. Add it to backend/.env before starting.",
    );
  }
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
  delayBetweenEmailsMs = parseNumber(
    process.env.DELAY_BETWEEN_EMAILS_MS,
    5000,
  ),
  onStatus = () => {},
}) {
  validatePreflight({ resumeFilePath, gmailAddress, gmailAppPassword });

  const allRecipients = await loadRecipients(recipientsFilePath);
  const pendingRecipients = allRecipients.filter(
    (recipient) =>
      recipient.status !== "sent" &&
      !isPlaceholderEmail(recipient.email) &&
      Boolean(recipient.email),
  );

  if (pendingRecipients.length === 0) {
    onStatus({
      type: "status",
      phase: "sending",
      message: "No pending recipients to email.",
      counters: {
        emailsFound: 0,
        emailsSent: 0,
        emailsFailed: 0,
      },
    });

    return {
      processedCount: 0,
      sentCount: 0,
      failedCount: 0,
    };
  }

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: gmailAddress,
      pass: gmailAppPassword,
    },
  });

  try {
    await transporter.verify();
  } catch (error) {
    throw new Error(
      `Gmail authentication failed. Verify your address and app password. ${error.message}`,
    );
  }

  const stats = {
    processedCount: 0,
    sentCount: 0,
    failedCount: 0,
  };

  const resumeAttachment = buildResumeAttachment(resumeFilePath, applicantName);

  for (const [index, recipient] of pendingRecipients.entries()) {
    stats.processedCount += 1;

    onStatus({
      type: "status",
      phase: "drafting",
      message: `Generating personalized email for ${recipient.email}`,
      counters: {
        emailsFound: pendingRecipients.length,
        emailsSent: stats.sentCount,
        emailsFailed: stats.failedCount,
      },
    });

    try {
      const draft = await generateEmailDraft({
        targetJobTitle,
        coreSkills,
        recipient,
        applicantName,
        applicantPhone,
        applicantLinkedIn,
        openaiModel,
      });

      onStatus({
        type: "status",
        phase: "sending",
        message: `Sending application to ${recipient.email}`,
      });

      await transporter.sendMail({
        from: `"${applicantName}" <${gmailAddress}>`,
        to: recipient.email,
        subject: draft.subject,
        text: draft.body,
        attachments: [
          {
            ...resumeAttachment,
            path: resumeFilePath,
          },
        ],
      });

      stats.sentCount += 1;
      recipient.status = "sent";
      await saveRecipients(recipientsFilePath, allRecipients);

      onStatus({
        type: "status",
        phase: "sending",
        message: `Email sent to ${recipient.email}`,
        counters: {
          emailsFound: pendingRecipients.length,
          emailsSent: stats.sentCount,
          emailsFailed: stats.failedCount,
        },
      });
    } catch (error) {
      stats.failedCount += 1;
      recipient.status = "failed";
      await saveRecipients(recipientsFilePath, allRecipients);

      onStatus({
        type: "status",
        phase: "sending",
        message: `Failed to send to ${recipient.email}: ${error.message}`,
        severity: "error",
        counters: {
          emailsFound: pendingRecipients.length,
          emailsSent: stats.sentCount,
          emailsFailed: stats.failedCount,
        },
      });
    }

    if (
      index < pendingRecipients.length - 1 &&
      delayBetweenEmailsMs > 0
    ) {
      await sleep(delayBetweenEmailsMs);
    }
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
  onStatus = () => {},
}) {
  validatePreflight({ resumeFilePath, gmailAddress, gmailAppPassword });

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
    onStatus,
  });

  return {
    searchUrl: scrapeResult.searchUrl,
    emailsFound: scrapeResult.foundCount,
    newEmailsSaved: scrapeResult.addedCount,
    emailsProcessed: sendStats.processedCount,
    emailsSent: sendStats.sentCount,
    emailsFailed: sendStats.failedCount,
  };
}

module.exports = {
  runAutomationBot,
};
