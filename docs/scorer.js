/**
 * scorer.js — in-browser TF-IDF job scorer
 *
 * Pure ES module. No side effects, no globals, no network calls.
 * Ported from localscore.py (Porter stemmer → lightweight suffix rules).
 *
 * Public API:
 *   buildScorer(cvText, jobs)  → Scorer instance
 *   scorer.score(job)          → { score, verdict, why, matches, gaps }
 *   rankJobs(cvText, jobs)     → jobs sorted by score, each augmented with scoring fields
 *
 * To swap in transformers.js embeddings later, replace buildScorer with one
 * that constructs a different Scorer implementing the same .score(job) interface.
 */

// ---------------------------------------------------------------------------
// Minimal suffix stemmer (covers the common cases without a full Porter impl)
// ---------------------------------------------------------------------------
const SUFFIXES = [
  [/ization$/, "ize"], [/isation$/, "ize"], [/ations$/, "ate"], [/ation$/, "ate"],
  [/ators$/, "ate"],   [/ator$/, "ate"],    [/alism$/, "al"],   [/alist$/, "al"],
  [/aliti$/, "al"],    [/alli$/, "al"],     [/fulness$/, "ful"],[/ousness$/, "ous"],
  [/iveness$/, "ive"], [/nesses$/, ""],     [/ments$/, ""],     [/ment$/, ""],
  [/ings$/, ""],       [/ing$/, ""],        [/edly$/, ""],      [/edly$/, ""],
  [/edly$/, ""],       [/ness$/, ""],       [/ists$/, ""],      [/ism$/, ""],
  [/ies$/, "y"],       [/ied$/, "y"],       [/ees$/, "ee"],     [/ers$/, "er"],
  [/ion$/, ""],        [/ous$/, ""],        [/ive$/, ""],       [/ful$/, ""],
  [/ble$/, ""],        [/al$/, ""],         [/ed$/, ""],        [/es$/, ""],
  [/er$/, ""],         [/ly$/, ""],         [/s$/, ""],
];

function stem(word) {
  if (word.length <= 4) return word;
  for (const [pat, rep] of SUFFIXES) {
    const candidate = word.replace(pat, rep);
    if (candidate.length >= 3 && candidate !== word) return candidate;
  }
  return word;
}

const STOPWORDS = new Set(`
a about above after again all also am an and any are as at be because been before being below
between both but by can could did do does doing down during each few for from further had has have
having he her here hers him his how i if in into is it its just me more most my no nor not now of
off on once only or other our ours out over own same she should so some such than that the their
theirs them then there these they this those through to too under until up us very was we were
what when where which while who whom why will with would you your yours etc eg ie per via within
work working role team join us ability strong experience years year including include includes
`.trim().split(/\s+/));

const TOKEN_RE = /[a-z][a-z0-9+#.\-]*[a-z0-9+#]|[a-z]/gi;

function tokenise(text, keepStop = false) {
  const out = [];
  for (const m of (text.match(TOKEN_RE) || [])) {
    const parts = (m === "c++" || m === "c#") ? [m] : m.toLowerCase().split(/[-./]/);
    for (const part of parts) {
      if (!part) continue;
      if (!keepStop && STOPWORDS.has(part)) continue;
      out.push(stem(part));
    }
  }
  return out;
}

function phraseTokens(phrase) {
  return tokenise(phrase, true);
}

function containsPhrase(tokSet, tokArr, phrase) {
  if (phrase.length === 0) return false;
  if (phrase.length === 1) return tokSet.has(phrase[0]);
  const n = phrase.length;
  for (let i = 0; i <= tokArr.length - n; i++) {
    let match = true;
    for (let j = 0; j < n; j++) {
      if (tokArr[i + j] !== phrase[j]) { match = false; break; }
    }
    if (match) return true;
  }
  return false;
}

function presentTerms(tokArr, vocab) {
  const tokSet = new Set(tokArr);
  const found = {};
  for (const [term, weight] of Object.entries(vocab)) {
    const phrase = phraseTokens(term);
    if (containsPhrase(tokSet, tokArr, phrase)) {
      found[term] = weight;
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// TF-IDF vector
// ---------------------------------------------------------------------------
function buildIdf(documents) {
  const n = documents.length;
  const df = new Map();
  for (const toks of documents) {
    for (const t of new Set(toks)) {
      df.set(t, (df.get(t) || 0) + 1);
    }
  }
  const idf = new Map();
  for (const [t, c] of df) {
    idf.set(t, Math.log((1 + n) / (1 + c)) + 1);
  }
  return idf;
}

function tfidfVec(toks, idf, fallbackIdf) {
  const tf = new Map();
  for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
  const v = new Map();
  let norm = 0;
  for (const [t, c] of tf) {
    const idfVal = idf.has(t) ? idf.get(t) : fallbackIdf;
    const val = (1 + Math.log(c)) * idfVal;
    v.set(t, val);
    norm += val * val;
  }
  norm = Math.sqrt(norm) || 1;
  for (const [t, val] of v) v.set(t, val / norm);
  return v;
}

function cosine(vecA, vecB) {
  const [small, big] = vecA.size < vecB.size ? [vecA, vecB] : [vecB, vecA];
  let dot = 0;
  for (const [t, val] of small) {
    if (big.has(t)) dot += val * big.get(t);
  }
  return dot;
}

// ---------------------------------------------------------------------------
// Default tech vocabulary — used to auto-detect skills from a CV.
// Keys are terms (phrases OK), values are relative weights 1–5.
// ---------------------------------------------------------------------------
export const TECH_VOCAB = {
  // Languages
  python: 3, javascript: 3, typescript: 3, java: 3, golang: 3, go: 3,
  rust: 3, "c++": 3, "c#": 3, ruby: 3, scala: 3, kotlin: 3, swift: 3,
  php: 2, bash: 2, shell: 2, elixir: 2, haskell: 2, clojure: 2,
  // Databases
  sql: 2, postgresql: 3, postgres: 3, mysql: 3, mongodb: 3, redis: 3,
  elasticsearch: 3, cassandra: 3, dynamodb: 3, bigquery: 3, snowflake: 3,
  clickhouse: 3, databricks: 3, neo4j: 2, sqlite: 2, supabase: 3,
  // Cloud
  aws: 3, gcp: 3, azure: 3, "google cloud": 3, "amazon web services": 3,
  ec2: 2, s3: 2, lambda: 2, cloudformation: 3,
  // DevOps / Infra
  kubernetes: 4, docker: 3, terraform: 3, ansible: 3, helm: 3,
  "ci/cd": 3, jenkins: 3, gitlab: 2, circleci: 2, github: 2,
  linux: 2, unix: 2, prometheus: 3, grafana: 3, datadog: 3, splunk: 3,
  nginx: 2, vault: 2, istio: 3, argocd: 3, pulumi: 3,
  // AI / ML
  "machine learning": 4, "deep learning": 4, pytorch: 4, tensorflow: 4,
  "scikit-learn": 3, numpy: 2, pandas: 2, transformers: 3,
  llm: 4, "large language model": 4, nlp: 4, "natural language processing": 4,
  "computer vision": 4, langchain: 3, "vector database": 3, rag: 3,
  mlflow: 3, "feature store": 3, openai: 3, "generative ai": 4,
  // Data Engineering
  spark: 3, kafka: 3, airflow: 3, dbt: 3, flink: 3, fivetran: 3,
  dagster: 3, "data pipeline": 3, etl: 3, elt: 3,
  "data warehouse": 3, "data lake": 3,
  // Web / API
  react: 3, vue: 3, angular: 3, nextjs: 3, nodejs: 3, "node.js": 3,
  graphql: 3, rest: 2, grpc: 3, fastapi: 3, django: 3, flask: 2, rails: 3,
  // Security
  "zero trust": 3, "soc 2": 3, gdpr: 2, "penetration testing": 3,
  // GTM / Solutions Engineering / Field roles
  "solutions engineer": 5, "solutions engineering": 5, "field engineer": 5,
  "solutions architect": 5, "technical account manager": 5,
  "pre-sales": 4, presales: 4, "proof of concept": 3, poc: 3,
  "technical sales": 4, "customer success": 3, "forward deployed": 4,
  integration: 2, api: 2, sdk: 2, webhook: 2, "product demo": 3,
  "value engineering": 4, "technical onboarding": 3, implementation: 2,
};

/**
 * Scan CV text for known skills and return them as skill weights.
 * Falls back to {} if nothing is detected (scoring then uses cosine only).
 */
export function inferCvSkills(cvText) {
  const toks = tokenise(cvText, true);
  return presentTerms(toks, TECH_VOCAB);
}

// ---------------------------------------------------------------------------
// Scorer class
// ---------------------------------------------------------------------------

const SKILL_FLOOR = 12;
const COSINE_FULL = 0.25;
const WEIGHT_OVERLAP = 0.6;
const APPLY_AT = 55;
const SKIP_BELOW = 25;

export class Scorer {
  /**
   * @param {string} cvText
   * @param {string[]} corpusTexts  — all job descriptions for IDF computation
   */
  constructor(cvText, corpusTexts) {
    this._cvToks = tokenise(cvText, true);
    const allDocs = corpusTexts.map(t => tokenise(t)).concat([tokenise(cvText)]);
    this._idf = buildIdf(allDocs);
    this._fallbackIdf = Math.log(1 + allDocs.length) + 1;
    this._cvVec = tfidfVec(tokenise(cvText), this._idf, this._fallbackIdf);
    // Extract CV vocabulary (single words only, for fast skill overlap check)
    this._cvSkillToks = new Set(this._cvToks.map(t => t));
  }

  /**
   * @param {string} title
   * @param {string} desc
   * @param {Object} skillWeights  — { "kubernetes": 5, "python": 3, … }
   * @returns {{ score, verdict, why, matches, gaps, topTerms }}
   */
  scoreText(title, desc, skillWeights = {}) {
    const combined = `${title}\n${desc}`;
    const textToks = tokenise(combined, true);
    // Title words count double for similarity
    const contentToks = tokenise(combined).concat(tokenise(title));

    const jobSkills = presentTerms(textToks, skillWeights);
    const askedWeight = Object.values(jobSkills).reduce((a, b) => a + b, 0);

    const have = {}, missing = {};
    const cvSkillMatches = presentTerms(this._cvToks, skillWeights);
    for (const [term, w] of Object.entries(jobSkills)) {
      if (cvSkillMatches[term] !== undefined) have[term] = w;
      else missing[term] = w;
    }
    const haveWeight = Object.values(have).reduce((a, b) => a + b, 0);
    const overlap = haveWeight / Math.max(askedWeight, SKILL_FLOOR);

    const jobVec = tfidfVec(contentToks, this._idf, this._fallbackIdf);
    const cos = cosine(this._cvVec, jobVec);
    const cosScaled = Math.min(1, cos / COSINE_FULL);

    const raw = 100 * (WEIGHT_OVERLAP * overlap + (1 - WEIGHT_OVERLAP) * cosScaled);
    const score = Math.max(0, Math.min(100, Math.round(raw)));

    const verdict = score >= APPLY_AT ? "apply" : score < SKIP_BELOW ? "skip" : "maybe";

    let why;
    if (Object.keys(have).length === 0 && askedWeight === 0 && cosScaled < 0.4) {
      why = "No skill keywords matched; ranked by text similarity only.";
    } else {
      why = `Skill overlap ${Math.round(100 * overlap)}% · text similarity ${Math.round(100 * cosScaled)}%.`;
    }

    const topN = (obj, n) =>
      Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);

    return {
      score,
      verdict,
      why,
      matches: topN(have, 5),
      gaps: topN(missing, 5),
      // Top content terms (not tied to skill list) for the "why matched" display
      topTerms: topN(have, 5),
    };
  }
}

/**
 * Build a Scorer from CV text and all job descriptions, then rank jobs.
 *
 * @param {string} cvText
 * @param {Object[]} jobs        — array of job objects from jobs.json
 * @param {Object} skillWeights  — optional { term: weight } from user input
 * @returns {Object[]} jobs sorted by score descending, each augmented with scoring fields
 */
export function rankJobs(cvText, jobs, skillWeights = {}) {
  const corpus = jobs.map(j => `${j.title}\n${j.desc}`);
  const scorer = new Scorer(cvText, corpus);

  return jobs
    .map(job => {
      const result = scorer.scoreText(job.title, job.desc, skillWeights);
      return { ...job, ...result };
    })
    .sort((a, b) => b.score - a.score);
}

/**
 * Build a Scorer instance for repeated scoring (e.g. after filter changes).
 * @param {string} cvText
 * @param {Object[]} jobs
 * @returns {Scorer}
 */
export function buildScorer(cvText, jobs) {
  const corpus = jobs.map(j => `${j.title}\n${j.desc}`);
  return new Scorer(cvText, corpus);
}
