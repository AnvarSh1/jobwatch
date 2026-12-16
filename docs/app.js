/**
 * app.js — JobWatch static UI
 *
 * Privacy contract (verify in devtools):
 *  - CV text never leaves this tab. No fetch/XHR carries it.
 *  - No localStorage, sessionStorage or IndexedDB is written.
 *  - Everything is gone on refresh.
 *  - The only network request is the initial fetch of jobs.json from the same origin.
 */
import { Scorer, inferCvSkills } from "./scorer.js";
import { extractText } from "./cv-parser.js";

// ── state ────────────────────────────────────────────────────────────────────
let allJobs      = [];
let rankedJobs   = [];
let cvText       = "";
let scorer       = null;
let skillWeights = {};
let selectedCompanies = new Set();   // empty = all companies shown
let meta = { generated_at: "", job_count: 0, company_count: 0 };

const MAX_RENDER = 200;   // cap initial render; "Show more" loads the rest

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
    showState("error", "Could not load jobs.json",
      `${e.message} — if running locally, start a small HTTP server:\n  python -m http.server 8080`);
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
  const zone  = document.getElementById("drop-zone");
  const input = document.getElementById("cv-file");
  if (!zone || !input) return;

  zone.addEventListener("click",   () => input.click());
  zone.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") input.click(); });
  zone.addEventListener("dragover",  e => { e.preventDefault(); zone.classList.add("drag-over"); });
  zone.addEventListener("dragleave", () => zone.classList.remove("drag-over"));
  zone.addEventListener("drop", e => {
    e.preventDefault();
    zone.classList.remove("drag-over");
    const file = e.dataTransfer.files[0];
    if (file) handleFile(file);
  });
  input.addEventListener("change", () => { if (input.files[0]) handleFile(input.files[0]); });
}

function setupPasteArea() {
  const textarea = document.getElementById("cv-paste");
  const btn      = document.getElementById("btn-use-paste");
  if (!textarea || !btn) return;
  textarea.addEventListener("input", () => { btn.disabled = !textarea.value.trim(); });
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

async function loadCv(text, source) {
  cvText       = text;
  skillWeights = inferCvSkills(text);
  const wordCount  = text.split(/\s+/).filter(Boolean).length;
  const skillCount = Object.keys(skillWeights).length;
  setCvStatus(
    `CV loaded from ${source} (${wordCount} words, ${skillCount} skills detected). Building model…`, "ok"
  );

  // Build IDF model — tokenises all job descriptions (CPU-heavy, one shot)
  setProgress(0, "Building TF-IDF model…");
  await tick();
  const corpus = allJobs.map(j => `${j.title}\n${j.desc}`);
  scorer = new Scorer(cvText, corpus);

  // Score jobs in async chunks to keep the UI responsive
  const CHUNK   = 400;
  const results = [];
  for (let i = 0; i < allJobs.length; i += CHUNK) {
    const slice = allJobs.slice(i, i + CHUNK);
    for (const job of slice) {
      const r = scorer.scoreText(job.title, job.desc, skillWeights);
      results.push({ ...job, ...r });
    }
    setProgress(
      (i + CHUNK) / allJobs.length,
      `Scoring… ${Math.min(i + CHUNK, allJobs.length)} / ${allJobs.length}`
    );
    await tick();
  }

  rankedJobs = results.sort((a, b) => b.score - a.score);
  clearProgress();
  renderResults(applyFilters(rankedJobs));
  updateMetaBar();
  setCvStatus(
    `CV loaded from ${source} (${wordCount} words, ${skillCount} skills). ${rankedJobs.length} jobs scored.`, "ok"
  );
}

function setCvStatus(msg, cls) {
  const el = document.getElementById("cv-status");
  if (!el) return;
  el.textContent = msg;
  el.className   = `cv-status${cls ? " " + cls : ""}`;
}

// ── progress bar ──────────────────────────────────────────────────────────────
function setProgress(fraction, label) {
  const wrap = document.getElementById("score-progress");
  const bar  = document.getElementById("score-progress-bar");
  const lbl  = document.getElementById("score-progress-label");
  if (!wrap) return;
  wrap.hidden = false;
  if (bar) bar.style.width = `${Math.min(100, Math.round(fraction * 100))}%`;
  if (lbl && label) lbl.textContent = label;
}

function clearProgress() {
  const wrap = document.getElementById("score-progress");
  if (wrap) wrap.hidden = true;
}

function tick() { return new Promise(r => setTimeout(r, 0)); }

// ── render ────────────────────────────────────────────────────────────────────
function renderUnscored() {
  const sorted = [...allJobs].sort((a, b) => a.company.localeCompare(b.company));
  renderResults(sorted, false);
}

function applyFilters(jobs) {
  const remote  = document.getElementById("filter-remote")?.value  || "all";
  const keyword = document.getElementById("filter-keyword")?.value.toLowerCase().trim() || "";
  const verdict = document.getElementById("filter-verdict")?.value || "all";
  const country = document.getElementById("filter-country")?.value || "";

  return jobs.filter(j => {
    if (remote === "remote" && !j.remote) return false;
    if (remote === "onsite" && j.remote)  return false;
    if (selectedCompanies.size && !selectedCompanies.has(j.slug)) return false;
    if (country && extractCountry(j.location) !== country) return false;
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
    container.innerHTML = `<div class="state-msg"><div class="state-icon">🔍</div><p>No jobs match the current filters.</p></div>`;
    updateResultCount(0);
    return;
  }

  const visible = jobs.slice(0, MAX_RENDER);
  container.innerHTML = visible.map(j => jobCard(j, scored && j.score !== undefined)).join("");

  if (jobs.length > MAX_RENDER) {
    const remaining = jobs.length - MAX_RENDER;
    const btn = document.createElement("button");
    btn.className   = "btn-load-more";
    btn.textContent = `Show ${remaining} more`;
    btn.addEventListener("click", () => {
      btn.remove();
      container.insertAdjacentHTML(
        "beforeend",
        jobs.slice(MAX_RENDER).map(j => jobCard(j, scored && j.score !== undefined)).join("")
      );
    });
    container.appendChild(btn);
  }

  updateResultCount(jobs.length);
}

function jobCard(job, hasScore) {
  const scoreHtml = hasScore
    ? `<div class="score-badge ${job.verdict}" title="${escHtml(job.why || "")}">${job.score}</div>`
    : `<div class="score-badge unscored" title="Upload your CV to score this posting">—</div>`;

  const loc = [job.location,
    job.remote && !job.location?.toLowerCase().includes("remote") ? "Remote" : ""
  ].filter(Boolean).join(" · ");

  const posted = job.posted ? `· ${job.posted}` : "";

  const matchTags = hasScore ? [
    ...(job.matches || []).map(t => `<span class="tag match" title="found in your CV">✓ ${t}</span>`),
    ...(job.gaps    || []).map(t => `<span class="tag gap"   title="asked for but not in your CV">? ${t}</span>`),
    job.remote ? `<span class="tag remote">remote</span>` : "",
  ].filter(Boolean).join("") : (job.remote ? `<span class="tag remote">remote</span>` : "");

  const whyHtml = hasScore && job.why
    ? `<div class="match-why">${escHtml(job.why)}</div>` : "";

  return `<article class="job-card" aria-label="${escHtml(job.title)} at ${escHtml(job.company)}">
  <div class="job-title"><a href="${escHtml(job.url)}" target="_blank" rel="noopener noreferrer">${escHtml(job.title)}</a></div>
  ${scoreHtml}
  <div class="job-meta">${escHtml(job.company)} · ${escHtml(loc)} ${posted}</div>
  ${matchTags ? `<div class="match-tags">${matchTags}</div>` : ""}
  ${whyHtml}
</article>`;
}

// ── country extraction ────────────────────────────────────────────────────────
const COUNTRY_MAP = [
  ["remote",          "Remote"],
  ["united states",   "United States"], ["usa",         "United States"],
  [", us",            "United States"], ["; us",        "United States"],
  ["california",      "United States"], ["new york",    "United States"],
  ["texas",           "United States"], ["colorado",    "United States"],
  ["washington",      "United States"], ["massachusetts","United States"],
  ["illinois",        "United States"], ["georgia",     "United States"],
  ["canada",          "Canada"],
  ["united kingdom",  "United Kingdom"], [", uk",       "United Kingdom"],
  ["london",          "United Kingdom"], ["edinburgh",  "United Kingdom"],
  ["manchester",      "United Kingdom"],
  ["netherlands",     "Netherlands"],    ["amsterdam",  "Netherlands"],
  ["germany",         "Germany"],        ["berlin",     "Germany"],
  ["munich",          "Germany"],        ["hamburg",    "Germany"],
  ["france",          "France"],         ["paris",      "France"],
  ["ireland",         "Ireland"],        ["dublin",     "Ireland"],
  ["sweden",          "Sweden"],         ["stockholm",  "Sweden"],
  ["denmark",         "Denmark"],        ["copenhagen", "Denmark"],
  ["finland",         "Finland"],        ["helsinki",   "Finland"],
  ["norway",          "Norway"],         ["oslo",       "Norway"],
  ["switzerland",     "Switzerland"],    ["zurich",     "Switzerland"],
  ["austria",         "Austria"],        ["vienna",     "Austria"],
  ["spain",           "Spain"],          ["madrid",     "Spain"],
  ["barcelona",       "Spain"],
  ["portugal",        "Portugal"],       ["lisbon",     "Portugal"],
  ["italy",           "Italy"],          ["milan",      "Italy"],
  ["poland",          "Poland"],         ["warsaw",     "Poland"],
  ["czech",           "Czech Republic"], ["prague",     "Czech Republic"],
  ["romania",         "Romania"],
  ["ukraine",         "Ukraine"],        ["kyiv",       "Ukraine"],
  ["israel",          "Israel"],         ["tel aviv",   "Israel"],
  ["singapore",       "Singapore"],
  ["australia",       "Australia"],      ["sydney",     "Australia"],
  ["melbourne",       "Australia"],
  ["india",           "India"],          ["bangalore",  "India"],
  ["mumbai",          "India"],
  ["japan",           "Japan"],          ["tokyo",      "Japan"],
  ["south korea",     "South Korea"],    ["seoul",      "South Korea"],
  ["brazil",          "Brazil"],
  ["mexico",          "Mexico"],
  ["indonesia",       "Indonesia"],
];

function extractCountry(location) {
  if (!location) return "";
  const loc = location.toLowerCase().trim();
  if (!loc) return "";
  for (const [keyword, country] of COUNTRY_MAP) {
    if (loc.includes(keyword)) return country;
  }
  return "Other";
}

function buildCountryOptions() {
  const counts = new Map();
  for (const job of allJobs) {
    const c = extractCountry(job.location);
    if (c) counts.set(c, (counts.get(c) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

// ── filters ───────────────────────────────────────────────────────────────────
function setupFilters() {
  const debouncedChange = debounce(onFilterChange, 250);
  document.getElementById("filter-remote")?.addEventListener("change", onFilterChange);
  document.getElementById("filter-verdict")?.addEventListener("change", onFilterChange);
  document.getElementById("filter-country")?.addEventListener("change", onFilterChange);
  document.getElementById("filter-keyword")?.addEventListener("input", debouncedChange);
}

function onFilterChange() {
  if (scorer && cvText) {
    renderResults(applyFilters(rankedJobs));
  } else {
    renderResults(applyFilters([...allJobs]), false);
  }
}

function populateCompanyFilter() {
  const list    = document.getElementById("company-checklist");
  const summary = document.getElementById("company-picker-summary");
  if (!list || list.dataset.populated) return;
  list.dataset.populated = "1";

  const companies = [...new Map(allJobs.map(j => [j.slug, j.company])).entries()]
    .sort((a, b) => a[1].localeCompare(b[1]));

  list.innerHTML = companies.map(([slug, name]) => `
<label class="company-check">
  <input type="checkbox" value="${escHtml(slug)}">
  <span>${escHtml(name)}</span>
</label>`).join("");

  list.addEventListener("change", () => {
    selectedCompanies.clear();
    list.querySelectorAll("input:checked").forEach(cb => selectedCompanies.add(cb.value));
    const n = selectedCompanies.size;
    if (summary) summary.textContent = n ? `${n} selected` : "All companies";
    onFilterChange();
  });

  // Country dropdown
  const sel = document.getElementById("filter-country");
  if (sel) {
    sel.innerHTML = `<option value="">All countries</option>` +
      buildCountryOptions()
        .map(([c, n]) => `<option value="${escHtml(c)}">${escHtml(c)} (${n})</option>`)
        .join("");
  }
}

// ── meta bar ──────────────────────────────────────────────────────────────────
function updateMetaBar() {
  const metaEl = document.getElementById("meta-updated");
  if (metaEl && meta.generated_at) {
    const d   = new Date(meta.generated_at);
    const fmt = d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
    metaEl.textContent = `${meta.job_count} postings from ${meta.company_count} companies · updated ${fmt}`;
  }
  const countEl = document.getElementById("result-count");
  if (countEl) countEl.textContent = scorer
    ? `${rankedJobs.length} postings ranked`
    : `${allJobs.length} postings`;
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

function debounce(fn, ms) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}
