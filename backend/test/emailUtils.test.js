const test = require("node:test");
const assert = require("node:assert/strict");
const { collectEmails, dedupeRecipients, isValidEmail, isPlaceholderEmail } = require("../src/services/emailUtils");

test("collectEmails extracts, lowercases and dedupes", () => {
  assert.deepEqual(
    collectEmails("Mail HR@Acme.com or hr@acme.com, cc jobs@beta.io."),
    ["hr@acme.com", "jobs@beta.io"]);
});
test("collectEmails handles empty/non-string input", () => {
  assert.deepEqual(collectEmails(""), []); assert.deepEqual(collectEmails(null), []);
});
test("isValidEmail rejects malformed addresses the old regex accepted", () => {
  for (const bad of ["a@b..c", "a..b@c.com", ".a@c.com", "a@-c.com", "a@c", "a b@c.com", ""])
    assert.equal(isValidEmail(bad), false, bad);
  assert.equal(isValidEmail("first.last+tag@sub.company.co.in"), true);
});
test("placeholder domains are detected", () => {
  assert.equal(isPlaceholderEmail("anyone@example.com"), true);
  assert.equal(isPlaceholderEmail("hr@acme.com"), false);
});
test("dedupeRecipients drops invalid/duplicate and strips CRLF", () => {
  const out = dedupeRecipients([
    { email: "HR@acme.com", name: "A\r\nBcc: x@y.z" },
    { email: "hr@acme.com" }, { email: "not-an-email" }, null,
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].email, "hr@acme.com");
  assert.ok(!/[\r\n]/.test(out[0].name));
  assert.equal(out[0].status, "pending");
});
