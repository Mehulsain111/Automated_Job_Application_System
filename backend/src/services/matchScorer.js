"use strict";
/**
 * Transparent resume <-> job-description match scoring.
 *
 * No ML, no black box: a known-skill dictionary (with aliases) is matched
 * against both texts, plus a keyword-coverage component over the job
 * description's significant tokens. The response includes the full
 * breakdown so the user can see exactly why a score was given.
 *
 * Score = 70% required-skill coverage + 30% keyword coverage
 * (keyword-only when the job description names no known skills).
 */

// Canonical skill -> aliases (all matched case-insensitively, whole phrase).
const SKILL_DICTIONARY = {
  JavaScript: ["javascript", "js", "ecmascript"],
  TypeScript: ["typescript"],
  Java: ["java"],
  Python: ["python"],
  "C++": ["c++", "cpp"],
  "C#": ["c#", "csharp"],
  C: ["c programming", "ansi c"],
  Go: ["golang"],
  Rust: ["rust"],
  PHP: ["php"],
  Ruby: ["ruby"],
  Kotlin: ["kotlin"],
  Swift: ["swift"],
  SQL: ["sql"],
  HTML: ["html", "html5"],
  CSS: ["css", "css3"],
  React: ["react", "react.js", "reactjs"],
  "Next.js": ["next.js", "nextjs"],
  Angular: ["angular"],
  Vue: ["vue", "vue.js", "vuejs"],
  "Node.js": ["node.js", "nodejs", "node"],
  Express: ["express", "express.js"],
  "Spring Boot": ["spring boot", "springboot"],
  Spring: ["spring"],
  Django: ["django"],
  Flask: ["flask"],
  Laravel: ["laravel"],
  ".NET": [".net", "dotnet", "asp.net"],
  "REST APIs": ["rest api", "rest apis", "restful", "rest"],
  GraphQL: ["graphql"],
  Microservices: ["microservices", "micro-services"],
  MySQL: ["mysql"],
  PostgreSQL: ["postgresql", "postgres"],
  MongoDB: ["mongodb", "mongo"],
  Redis: ["redis"],
  SQLite: ["sqlite"],
  Firebase: ["firebase"],
  Docker: ["docker"],
  Kubernetes: ["kubernetes", "k8s"],
  AWS: ["aws", "amazon web services"],
  Azure: ["azure"],
  GCP: ["gcp", "google cloud"],
  Git: ["git", "github", "gitlab"],
  "CI/CD": ["ci/cd", "continuous integration", "continuous delivery"],
  Jenkins: ["jenkins"],
  Linux: ["linux", "unix"],
  "Machine Learning": ["machine learning", "ml models"],
  "Deep Learning": ["deep learning"],
  TensorFlow: ["tensorflow"],
  PyTorch: ["pytorch"],
  "Data Analysis": ["data analysis", "data analytics"],
  Pandas: ["pandas"],
  NumPy: ["numpy"],
  Excel: ["excel"],
  "Power BI": ["power bi"],
  Tableau: ["tableau"],
  Selenium: ["selenium"],
  Puppeteer: ["puppeteer"],
  Jest: ["jest"],
  JUnit: ["junit"],
  "Unit Testing": ["unit testing", "unit tests"],
  Agile: ["agile", "scrum"],
  Jira: ["jira"],
  Figma: ["figma"],
  "Tailwind CSS": ["tailwind", "tailwind css"],
  Bootstrap: ["bootstrap"],
  Redux: ["redux"],
  "System Design": ["system design"],
  "Data Structures": ["data structures", "dsa"],
  Algorithms: ["algorithms"],
  OOP: ["oop", "object-oriented", "object oriented"],
  DBMS: ["dbms", "database management"],
  "Operating Systems": ["operating systems"],
  "Computer Networks": ["computer networks", "networking"],
  "Prompt Engineering": ["prompt engineering"],
  OpenAI: ["openai", "gpt", "chatgpt"],
  NLP: ["nlp", "natural language processing"],
  "Problem Solving": ["problem solving"],
  Communication: ["communication"],
  Leadership: ["leadership"],
  Teamwork: ["teamwork", "team work", "collaboration"],
};

const STOPWORDS = new Set((
  "the and for with you your our are will who this that from have has had "
  + "work working team role job candidate experience years year skills skill "
  + "knowledge ability able strong good excellent using use used develop "
  + "development design build building support including include includes "
  + "required requirements responsibilities qualifications preferred plus "
  + "looking join help drive ensure across within into per day days "
  + "opportunity company business product products software applications "
  + "application engineer engineering developer developers technology "
  + "technologies solutions solution services service systems system "
  + "environment tools tool best practices practice quality performance "
  + "new various multiple related field degree bachelor master equivalent "
  + "etc also well must should would can could may might about their they "
  + "them then than more most other others such only over under between "
  + "through during before after each both all any own same too very "
  + "just because but not are was were been being have having does did "
  + "doing would shall will can could may might must ought need dare"
).split(/\s+/));

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function phrasePattern(phrase) {
  // Whole-phrase match that still works for "c++", "node.js", ".net".
  return new RegExp(`(?<![a-z0-9])${escapeRegExp(phrase.toLowerCase())}(?![a-z0-9])`, "i");
}

function extractDictionarySkills(text) {
  const haystack = ` ${String(text || "").toLowerCase()} `;
  const found = [];
  for (const [skill, aliases] of Object.entries(SKILL_DICTIONARY)) {
    if (aliases.some((alias) => phrasePattern(alias).test(haystack))) found.push(skill);
  }
  // "Spring Boot" already implies Spring; do not double-count it.
  return found.includes("Spring Boot") ? found.filter((s) => s !== "Spring") : found;
}

/** Split a free-text skills field ("Java\nSpring Boot, SQL") into entries. */
function parseSkillList(coreSkills) {
  if (Array.isArray(coreSkills)) {
    return coreSkills.map((s) => String(s).trim()).filter(Boolean).slice(0, 50);
  }
  return String(coreSkills || "")
    .split(/[\n,;•|]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 50);
}

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9+#. ]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^\.+|\.+$/g, ""))
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t) && !/^\d+$/.test(t));
}

function keywordCoverage(candidateText, jobDescription) {
  const jobTokens = tokenize(jobDescription);
  const frequencies = new Map();
  for (const token of jobTokens) frequencies.set(token, (frequencies.get(token) || 0) + 1);
  // Keep the most-mentioned significant keywords (max 40) as the target set.
  const keywords = [...frequencies.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 40)
    .map(([token]) => token);
  const candidateTokens = new Set(tokenize(candidateText));
  const covered = keywords.filter((k) => candidateTokens.has(k));
  return {
    keywords,
    coveredKeywords: covered,
    coverage: keywords.length === 0 ? 0 : covered.length / keywords.length,
  };
}

/**
 * scoreMatch({ resumeText, coreSkills, jobDescription, jobTitle })
 * -> { score, matchScore, matchedSkills, missingSkills, breakdown, explanation }
 */
function scoreMatch({ resumeText = "", coreSkills = "", jobDescription = "", jobTitle = "" } = {}) {
  const candidateText = `${resumeText || ""}\n${Array.isArray(coreSkills) ? coreSkills.join("\n") : coreSkills || ""}`;
  const jobText = `${jobTitle || ""}\n${jobDescription || ""}`;

  const requiredSkills = extractDictionarySkills(jobText);
  const candidateDictionarySkills = new Set(extractDictionarySkills(candidateText));

  // Explicitly listed skills count too, even if they are not in the dictionary:
  // if the user lists "Kafka" and the job text mentions Kafka, it is a match.
  const explicitSkills = parseSkillList(coreSkills);
  for (const skill of explicitSkills) {
    const canonical = Object.keys(SKILL_DICTIONARY)
      .find((name) => name.toLowerCase() === skill.toLowerCase());
    if (canonical) {
      candidateDictionarySkills.add(canonical);
      continue;
    }
    if (phrasePattern(skill).test(` ${jobText.toLowerCase()} `) && !requiredSkills.includes(skill)) {
      requiredSkills.push(skill);
      candidateDictionarySkills.add(skill);
    }
  }

  const matchedSkills = requiredSkills.filter((s) => candidateDictionarySkills.has(s));
  const missingSkills = requiredSkills.filter((s) => !candidateDictionarySkills.has(s));
  const skillCoverage = requiredSkills.length === 0
    ? null
    : matchedSkills.length / requiredSkills.length;

  const keywords = keywordCoverage(candidateText, jobText);
  const weighted = skillCoverage === null
    ? keywords.coverage
    : 0.7 * skillCoverage + 0.3 * keywords.coverage;
  const score = Math.max(0, Math.min(100, Math.round(weighted * 100)));

  const breakdown = {
    skillScore: skillCoverage === null ? null : Math.round(skillCoverage * 100),
    keywordScore: Math.round(keywords.coverage * 100),
    requiredSkillCount: requiredSkills.length,
    matchedSkillCount: matchedSkills.length,
    missingSkillCount: missingSkills.length,
    keywordCount: keywords.keywords.length,
    coveredKeywordCount: keywords.coveredKeywords.length,
    coveredKeywords: keywords.coveredKeywords.slice(0, 20),
    weights: skillCoverage === null
      ? { skills: 0, keywords: 1 }
      : { skills: 0.7, keywords: 0.3 },
  };

  const explanationParts = [];
  if (requiredSkills.length > 0) {
    explanationParts.push(
      `Matched ${matchedSkills.length} of ${requiredSkills.length} skills named in the job description`
      + (matchedSkills.length ? ` (${matchedSkills.join(", ")})` : "")
      + (missingSkills.length ? `; missing: ${missingSkills.join(", ")}.` : "."),
    );
  } else {
    explanationParts.push("No known skills were detected in the job description, so the score is based on keyword overlap only.");
  }
  explanationParts.push(
    `Keyword coverage: ${keywords.coveredKeywords.length}/${keywords.keywords.length} significant job keywords appear in the resume/skills text.`,
  );
  explanationParts.push(
    skillCoverage === null
      ? "Final score = keyword coverage."
      : "Final score = 70% skill coverage + 30% keyword coverage.",
  );

  return {
    score,
    matchScore: score,
    matchedSkills,
    missingSkills,
    breakdown,
    explanation: explanationParts.join(" "),
  };
}

module.exports = {
  SKILL_DICTIONARY, extractDictionarySkills, parseSkillList, tokenize, scoreMatch,
};
