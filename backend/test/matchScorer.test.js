const test = require("node:test");
const assert = require("node:assert/strict");
const { scoreMatch, extractDictionarySkills, parseSkillList } = require("../src/services/matchScorer");

test("strong match scores high with matched/missing skills and breakdown", () => {
  const result = scoreMatch({
    resumeText: "Java developer with Spring Boot, REST APIs, SQL and Git experience.",
    coreSkills: "Java\nSpring Boot\nREST APIs\nSQL",
    jobDescription: "We need Java, Spring Boot, REST APIs, SQL, Docker and Kubernetes experience.",
    jobTitle: "Java Developer",
  });
  assert.ok(result.score >= 60 && result.score <= 100, `score ${result.score}`);
  assert.equal(result.matchScore, result.score);
  assert.ok(result.matchedSkills.includes("Java"));
  assert.ok(result.matchedSkills.includes("Spring Boot"));
  assert.deepEqual(result.missingSkills.sort(), ["Docker", "Kubernetes"]);
  assert.equal(result.breakdown.requiredSkillCount, 6);
  assert.match(result.explanation, /70% skill coverage/);
});

test("no overlap scores low; Java does not match JavaScript", () => {
  const result = scoreMatch({
    resumeText: "Python and Django developer.",
    coreSkills: "Python",
    jobDescription: "JavaScript and React and TypeScript required.",
  });
  assert.ok(result.score < 30, `score ${result.score}`);
  assert.ok(result.missingSkills.includes("JavaScript"));
  assert.ok(!extractDictionarySkills("JavaScript only").includes("Java"));
  assert.ok(extractDictionarySkills("Node.js and C++ and C#").includes("Node.js"));
});

test("explicit non-dictionary skills count when the job mentions them", () => {
  const result = scoreMatch({
    coreSkills: "Kafka\nJava",
    jobDescription: "Kafka streaming experience with Java services.",
  });
  assert.ok(result.matchedSkills.includes("Kafka"));
  assert.ok(result.matchedSkills.includes("Java"));
});

test("job with no known skills falls back to keyword coverage", () => {
  const result = scoreMatch({
    resumeText: "warehouse logistics inventory forklift shipping",
    jobDescription: "warehouse logistics inventory shipping role",
  });
  assert.equal(result.breakdown.skillScore, null);
  assert.ok(result.score > 50);
  assert.match(result.explanation, /keyword/);
});

test("empty inputs score 0 and parseSkillList splits lines/commas", () => {
  assert.equal(scoreMatch({}).score, 0);
  assert.deepEqual(parseSkillList("Java, SQL\nGit; Docker"), ["Java", "SQL", "Git", "Docker"]);
});
