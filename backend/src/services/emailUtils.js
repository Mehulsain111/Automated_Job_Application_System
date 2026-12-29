const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[A-Za-z]{2,}/g;
// Stricter than "something@something.something": no leading/trailing/consecutive
// dots in the local part, and domain labels may not start/end with a hyphen.
const EMAIL_VALIDATION_REGEX =
  /^[A-Za-z0-9_%+-]+(?:\.[A-Za-z0-9_%+-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
const PLACEHOLDER_DOMAINS = new Set(["example.com", "example.org", "example.net"]);

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isValidEmail(value) {
  const email = normalizeEmail(value);
  return email.length <= 254 && EMAIL_VALIDATION_REGEX.test(email);
}

function isPlaceholderEmail(email) {
  const normalized = normalizeEmail(email);
  const domain = normalized.split("@")[1] || "";
  return PLACEHOLDER_DOMAINS.has(domain);
}

// Strip CR/LF (and other control chars) so scraped/stored values can never
// inject extra headers into an outgoing email.
function cleanText(value, maxLength = 500) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, maxLength);
}

function collectEmails(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  const uniqueEmails = new Set();
  for (const match of text.match(EMAIL_REGEX) || []) {
    const email = normalizeEmail(match).replace(/\.+$/, "");
    if (isValidEmail(email)) uniqueEmails.add(email);
  }
  return [...uniqueEmails];
}

function normalizeRecipient(recipient) {
  if (!recipient || typeof recipient !== "object") return null;
  const email = normalizeEmail(recipient.email);
  if (!isValidEmail(email)) return null;
  return {
    email,
    name: cleanText(recipient.name, 120),
    company: cleanText(recipient.company, 160),
    postContext: cleanText(recipient.postContext, 2000),
    status:
      recipient.status === "sent" || recipient.status === "failed"
        ? recipient.status
        : "pending",
  };
}

function dedupeRecipients(recipients) {
  const uniqueRecipients = [];
  const seenEmails = new Set();
  for (const recipient of Array.isArray(recipients) ? recipients : []) {
    const normalized = normalizeRecipient(recipient);
    if (!normalized || seenEmails.has(normalized.email)) continue;
    seenEmails.add(normalized.email);
    uniqueRecipients.push(normalized);
  }
  return uniqueRecipients;
}

module.exports = {
  collectEmails,
  dedupeRecipients,
  isPlaceholderEmail,
  isValidEmail,
  normalizeEmail,
  normalizeRecipient,
  cleanText,
};
