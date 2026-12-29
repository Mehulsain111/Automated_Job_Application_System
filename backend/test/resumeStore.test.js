const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
const { isAllowedResume, saveResume, resolveResumePath, pruneExpiredResumes } = require("../src/services/resumeStore");
const pdf = (name="r.pdf", mime="application/pdf", body="%PDF-1.7 fake") =>
  ({ originalname: name, mimetype: mime, buffer: Buffer.from(body) });

test("accepts a real PDF signature with matching extension/MIME", () => {
  assert.equal(isAllowedResume(pdf()), true);
});
test("rejects renamed non-PDF, MIME/extension mismatch, and empty file", () => {
  assert.equal(isAllowedResume(pdf("r.pdf","application/pdf","MZ executable")), false);
  assert.equal(isAllowedResume(pdf("r.docx","application/pdf")), false);
  assert.equal(isAllowedResume(pdf("r.pdf","application/pdf","")), false);
  assert.equal(isAllowedResume(null), false);
});
test("save + resolve round-trip; traversal and prefix tricks rejected", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resumes-"));
  const saved = await saveResume(pdf(), dir);
  assert.equal(resolveResumePath(saved.resumeId, dir), saved.storedPath);
  assert.equal(resolveResumePath("../../etc/passwd", dir), null);
  assert.equal(resolveResumePath(saved.resumeId + "-evil", dir), null);
  fs.writeFileSync(path.join(dir, saved.resumeId + "-evil.pdf"), "%PDF-");
  assert.equal(resolveResumePath(saved.resumeId, dir), saved.storedPath);
});
test("prune removes only files older than 24h", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resumes-"));
  const old = path.join(dir, "old.pdf"); fs.writeFileSync(old, "%PDF-");
  const past = Date.now() - 25*60*60*1000; fs.utimesSync(old, new Date(past), new Date(past));
  const fresh = path.join(dir, "fresh.pdf"); fs.writeFileSync(fresh, "%PDF-");
  assert.equal(pruneExpiredResumes(dir), 1);
  assert.ok(fs.existsSync(fresh) && !fs.existsSync(old));
});
