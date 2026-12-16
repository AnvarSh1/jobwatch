/**
 * Tests for docs/scorer.js — run with: node test_scorer.mjs
 * No external dependencies; uses Node's built-in assert module.
 */
import assert from "node:assert/strict";
import { Scorer, rankJobs, buildScorer } from "./docs/scorer.js";

let passed = 0, failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (e) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${e.message}`);
    failed++;
  }
}

const CV = `
Senior Field Engineer. Migrated customers to Azure, Kubernetes, Spark on Kubernetes.
OAuth integration, Python, Terraform. Five years building data platforms.
`;

const SKILLS = { spark: 5, kubernetes: 5, python: 3, azure: 3, terraform: 2 };

const JOBS = [
  { id: "j1", title: "Solutions Engineer", desc: "Spark, Kubernetes, Azure migration, OAuth, Python, Terraform with customers." },
  { id: "j2", title: "Solutions Engineer", desc: "Sell insurance products to retail clients and manage pipeline." },
  { id: "j3", title: "Staff Solutions Engineer", desc: "Java and Spark. Managing a team of engineers. 12+ years required." },
  { id: "j4", title: "Field Engineer", desc: "kubernetes python azure data platform cloud customers" },
  { id: "j5", title: "Accountant", desc: "Prepare tax returns for retail clients." },
];

console.log("\nscorer.js tests\n");

test("high-match job scores above low-match job", () => {
  const scorer = buildScorer(CV, JOBS.map(j => `${j.title}\n${j.desc}`));
  const good = scorer.scoreText(JOBS[0].title, JOBS[0].desc, SKILLS);
  const bad  = scorer.scoreText(JOBS[1].title, JOBS[1].desc, SKILLS);
  assert.ok(good.score > bad.score + 20, `good=${good.score} bad=${bad.score}`);
});

test("low-match job gets verdict='skip'", () => {
  const scorer = buildScorer(CV, JOBS.map(j => `${j.title}\n${j.desc}`));
  const r = scorer.scoreText(JOBS[1].title, JOBS[1].desc, SKILLS);
  assert.equal(r.verdict, "skip", `score=${r.score}`);
});

test("high-match job gets verdict='apply'", () => {
  const scorer = buildScorer(CV, JOBS.map(j => `${j.title}\n${j.desc}`));
  const r = scorer.scoreText(JOBS[0].title, JOBS[0].desc, SKILLS);
  assert.equal(r.verdict, "apply", `score=${r.score}`);
});

test("matches contains skills found in both CV and job", () => {
  const scorer = buildScorer(CV, JOBS.map(j => `${j.title}\n${j.desc}`));
  const r = scorer.scoreText(JOBS[0].title, JOBS[0].desc, SKILLS);
  assert.ok(r.matches.length > 0, "expected at least one match");
  // kubernetes and python should appear
  assert.ok(
    r.matches.some(m => ["kubernetes", "python", "azure"].includes(m)),
    `matches=${r.matches}`
  );
});

test("gaps contains skills in job but not CV", () => {
  const scorer = buildScorer(CV, JOBS.map(j => `${j.title}\n${j.desc}`));
  const skillsWithJava = { ...SKILLS, java: 4 };
  const r = scorer.scoreText(JOBS[2].title, JOBS[2].desc, skillsWithJava);
  assert.ok(r.gaps.includes("java"), `gaps=${r.gaps}`);
});

test("rankJobs returns all jobs sorted by score desc", () => {
  const ranked = rankJobs(CV, JOBS, SKILLS);
  assert.equal(ranked.length, JOBS.length);
  for (let i = 1; i < ranked.length; i++) {
    assert.ok(ranked[i - 1].score >= ranked[i].score,
      `out of order at ${i}: ${ranked[i-1].score} < ${ranked[i].score}`);
  }
});

test("rankJobs augments jobs with score, verdict, matches, gaps, why", () => {
  const ranked = rankJobs(CV, JOBS, SKILLS);
  for (const j of ranked) {
    assert.ok(typeof j.score === "number");
    assert.ok(["apply", "maybe", "skip"].includes(j.verdict));
    assert.ok(Array.isArray(j.matches));
    assert.ok(Array.isArray(j.gaps));
    assert.ok(typeof j.why === "string");
  }
});

test("score is in [0, 100]", () => {
  const ranked = rankJobs(CV, JOBS, SKILLS);
  for (const j of ranked) {
    assert.ok(j.score >= 0 && j.score <= 100, `score=${j.score}`);
  }
});

test("jobs with no skill overlap still get a score from text similarity", () => {
  const scorer = buildScorer(CV, [JOBS[4].title + "\n" + JOBS[4].desc]);
  const r = scorer.scoreText(JOBS[4].title, JOBS[4].desc, SKILLS);
  assert.ok(typeof r.score === "number");
  assert.ok(r.score >= 0);
});

test("empty CV scores all jobs low", () => {
  const ranked = rankJobs("", JOBS, SKILLS);
  for (const j of ranked) {
    assert.ok(j.score < 40, `score for ${j.id}=${j.score} with empty CV`);
  }
});

test("stemming: 'migrations' matches skill 'migration'", () => {
  const scorer = buildScorer("migration specialist", ["migration"]);
  const r = scorer.scoreText("Engineer", "Kubernetes migrations and data migration work.", { migration: 4 });
  assert.ok(r.matches.includes("migration"), `matches=${r.matches}`);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
