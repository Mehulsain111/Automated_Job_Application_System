const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_VALIDATION_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isPlaceholderEmail(email) {
  return normalizeEmail(email) === "example@example.com";
}

function collectEmails(text) {
  if (typeof text !== "string" || text.length === 0) {
    return [];
  }

  const matches = text.match(EMAIL_REGEX) || [];
  const uniqueEmails = new Set();

  for (const match of matches) {
    const email = normalizeEmail(match);
    if (email && EMAIL_VALIDATION_REGEX.test(email)) {
      uniqueEmails.add(email);
    }
  }

  return [...uniqueEmails];
}

function normalizeRecipient(recipient) {
  if (!recipient || typeof recipient !== "object") {
    return null;
  }

  const email = normalizeEmail(recipient.email);
  if (!email || !EMAIL_VALIDATION_REGEX.test(email)) {
    return null;
  }

  return {
    email,
    name: typeof recipient.name === "string" ? recipient.name.trim() : "",
    company: typeof recipient.company === "string" ? recipient.company.trim() : "",
    postContext:
      typeof recipient.postContext === "string"
        ? recipient.postContext.trim()
        : "",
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
    if (!normalized || seenEmails.has(normalized.email)) {
      continue;
    }

    seenEmails.add(normalized.email);
    uniqueRecipients.push(normalized);
  }

  return uniqueRecipients;
}

module.exports = {
  collectEmails,
  dedupeRecipients,
  isPlaceholderEmail,
  normalizeEmail,
  normalizeRecipient,
};
