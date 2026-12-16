/**
 * app.js — JobWatch static UI
 *
 * Privacy contract (verify in devtools):
 *  - CV text never leaves this tab. No fetch/XHR carries it.
 *  - No localStorage, sessionStorage or IndexedDB is written.
 *  - Everything is gone on refresh.
 *  - The only network request is the initial fetch of jobs.json from the same origin.
 */
import { rankJobs, buildScorer } from "./scorer.js";
import { extractText } from "./cv-parser.js";

// ── state ────────────────────────────────────────────────────────────────────
let allJobs = [];        // raw jobs from jobs.json
let rankedJobs = [];     // scored + sorted
let cvText = "";
let scorer = null;
let meta = { generated_at: "", job_count: 0, company_count: 0 };

// Default skill weights used when no CV is loaded (shows unscored listing)
const DEFAULT_SKILL_WEIGHTS = {};

// ── boot ─────────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", async () => {
  setupThemeToggle();
  setupDropZone();
  setupPasteArea();
  setupFilters();

  showState("loading", "Loading job listings…", "");
  try {
    const res = await fetch("./jobs.json");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    allJobs = data.jobs || [];
    meta = data;
    updateMetaBar();
    renderUnscored();
  } catch (e) {
    showState("error", "Could not load jobs.json", `${e.message} — if running locally, start a small HTTP server:\n  python -m http.server 8080`);
  }
});

// ── theme ─────────────────────────────────────────────────────────────────────
function setupThemeToggle() {
  const btn = document.getElementById("theme-toggle");
  if (!btn) return;
  btn.addEventListener("click", () => {
    const html = document.documentElement;
    const current = html.dataset.theme;
    if (!current) {
      const sysDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
      html.dataset.theme = sysDark ? "light" : "dark";
    } else {
      html.dataset.theme = current === "dark" ? "light" : "dark";
    }
  });
}

// ── CV upload / paste ─────────────────────────────────────────────────────────
function setupDropZone() {
  const zone = document.getElementById("drop-zone");
  const input = document.getElementById("cv-file");
  if (!zone || !input) return;

  zone.addEventListener("click", () => input.click());
  zone.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") input.click(); });

  zone.addEventListener("dragover", e => { e.preventDefault(); zone.classList.add("drag-over"); });
  zone.addEventListener("dragleave", () => zone.classList.remove("drag-over"));
  zone.addEventListener("drop", e => {
    e.preventDefault();
    zone.classList.remove("drag-over");
    const file = e.dataTransfer.files[0];
    if (file) handleFile(file);
  });

  input.addEventListener("change", () => {
    if (input.files[0]) handleFile(input.files[0]);
  });
}

function setupPasteArea() {
  const textarea = document.getElementById("cv-paste");
  const btn = document.getElementById("btn-use-paste");
  if (!textarea || !btn) return;

  textarea.addEventListener("input", () => {
    btn.disabled = !textarea.value.trim();
  });

  btn.addEventListener("click", () => {
    const text = textarea.value.trim();
    if (text) loadCv(text, "pasted text");
  });
}

async function handleFile(file) {
  setCvStatus("Reading…", "");
  try {
    const text = await extractText(file);
    loadCv(text, file.name);
  } catch (e) {
    setCvStatus(e.message, "error");
  }
}

function loadCv(text, source) {
  cvText = text;
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  setCvStatus(`CV loaded from ${source} (${wordCount} words). Scoring…`, "ok");

  // Build scorer against full corpus for good IDF
  scorer = buildScorer(cvText, allJobs.map(j => `${j.title}\n${j.desc}`));
  scoreAndRender();
}

function setCvStatus(msg, cls) {
  const el = document.getElementById("cv-status");
  if (!el) return;
  el.textContent = msg;
  el.className = `cv-status${cls ? " " + cls : ""}`;
}

// ── scoring + render ──────────────────────────────────────────────────────────
function scoreAndRender() {
  if (!scorer || !cvText) return;
  rankedJobs = rankJobs(cvText, allJobs, DEFAULT_SKILL_WEIGHTS);
  renderResults(applyFilters(rankedJobs));
  updateMetaBar();
}

function renderUnscored() {
  // Show all jobs alphabetically with no score badge until a CV is loaded
  const sorted = [...allJobs].sort((a, b) => a.company.localeCompare(b.company));
  renderResults(sorted, false);
}

function applyFilters(jobs) {
  const remote   = document.getElementById("filter-remote")?.value   || "all";
  const company  = document.getElementById("filter-company")?.value  || "";
  const keyword  = document.getElementById("filter-keyword")?.value.toLowerCase().trim() || "";
  const verdict  = document.getElementById("filter-verdict")?.value  || "all";

  return jobs.filter(j => {
    if (remote === "remote" && !j.remote) return false;
    if (remote === "onsite" && j.remote)  return false;
    if (company && j.slug !== company)    return false;
    if (keyword) {
      const hay = `${j.title} ${j.company} ${j.location} ${j.desc}`.toLowerCase();
      if (!hay.includes(keyword)) return false;
    }
    if (verdict !== "all" && j.verdict && j.verdict !== verdict) return false;
    return true;
  });
}

function renderResults(jobs, scored = true) {
  const container = document.getElementById("results");
  if (!container) return;

  if (jobs.length === 0) {
    container.innerHTML = `<div class="state-msg"><div class="state-icon">🔍</div><p>No jobs match the current filters. Try loosening them.</p></div>`;
    updateResultCount(0);
    return;
  }

  container.innerHTML = jobs.map(j => jobCard(j, scored && j.score !== undefined)).join("");
  updateResultCount(jobs.length);
}

function jobCard(job, hasScore) {
  const scoreHtml = hasScore
    ? `<div class="score-badge ${job.verdict}" title="${job.why || ""}">${job.score}</div>`
    : `<div class="score-badge unscored" title="Upload your CV to score this posting">—</div>`;

  const loc = [job.location, job.remote && !job.location.toLowerCase().includes("remote") ? "Remote" : ""]
    .filter(Boolean).join(" · ");

  const posted = job.posted ? `· ${job.posted}` : "";

  const matchTags = hasScore ? [
    ...(job.matches || []).map(t => `<span class="tag match" title="found in your CV">✓ ${t}</span>`),
    ...(job.gaps    || []).map(t => `<span class="tag gap"   title="asked for but not in your CV">? ${t}</span>`),
    job.remote ? `<span class="tag remote">remote</span>` : "",
  ].filter(Boolean).join("") : (job.remote ? `<span class="tag remote">remote</span>` : "");

  const whyHtml = hasScore && job.why
    ? `<div class="match-why">${escHtml(job.why)}</div>`
    : "";

  return `
<article class="job-card" aria-label="${escHtml(job.title)} at ${escHtml(job.company)}">
  <div class="job-title"><a href="${escHtml(job.url)}" target="_blank" rel="noopener noreferrer">${escHtml(job.title)}</a></div>
  ${scoreHtml}
  <div class="job-meta">${escHtml(job.company)} · ${escHtml(loc)} ${posted}</div>
  ${matchTags ? `<div class="match-tags">${matchTags}</div>` : ""}
  ${whyHtml}
</article>`.trim();
}

// ── filters ───────────────────────────────────────────────────────────────────
function setupFilters() {
  ["filter-remote", "filter-company", "filter-keyword", "filter-verdict"].forEach(id => {
    document.getElementById(id)?.addEventListener("input", onFilterChange);
    document.getElementById(id)?.addEventListener("change", onFilterChange);
  });
}

function onFilterChange() {
  if (scorer && cvText) {
    renderResults(applyFilters(rankedJobs));
  } else {
    renderResults(applyFilters(allJobs.map(j => ({ ...j }))), false);
  }
}

function populateCompanyFilter() {
  const sel = document.getElementById("filter-company");
  if (!sel) return;
  const companies = [...new Map(allJobs.map(j => [j.slug, j.company])).entries()]
    .sort((a, b) => a[1].localeCompare(b[1]));
  sel.innerHTML = `<option value="">All companies</option>` +
    companies.map(([slug, name]) => `<option value="${escHtml(slug)}">${escHtml(name)}</option>`).join("");
}

// ── meta bar ──────────────────────────────────────────────────────────────────
function updateMetaBar() {
  const countEl = document.getElementById("result-count");
  const metaEl  = document.getElementById("meta-updated");
  if (metaEl && meta.generated_at) {
    const d = new Date(meta.generated_at);
    const fmt = d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
    metaEl.textContent = `${meta.job_count} postings from ${meta.company_count} companies · updated ${fmt}`;
  }
  if (!countEl) return;
  if (scorer) {
    countEl.textContent = `${rankedJobs.length} postings ranked`;
  } else {
    countEl.textContent = `${allJobs.length} postings`;
  }
  // Populate company filter once we have jobs
  populateCompanyFilter();
}

function updateResultCount(n) {
  const el = document.getElementById("result-count");
  if (el) el.textContent = `${n} postings${scorer ? " ranked" : ""}`;
}

// ── loading / error states ───────────────────────────────────────────────────
function showState(type, heading, detail) {
  const container = document.getElementById("results");
  if (!container) return;
  const icon = type === "loading" ? "⏳" : type === "error" ? "⚠️" : "📋";
  container.innerHTML = `
<div class="state-msg">
  <div class="state-icon">${icon}</div>
  <strong>${escHtml(heading)}</strong>
  ${detail ? `<p>${escHtml(detail)}</p>` : ""}
</div>`;
}

// ── helpers ───────────────────────────────────────────────────────────────────
function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
