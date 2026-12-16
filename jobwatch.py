#!/usr/bin/env python3
"""jobwatch: watch company job boards for roles that fit your CV.

Pulls public job feeds (Greenhouse, Ashby, Lever, optionally Remotive), keeps a
local SQLite history, filters by title / location / language, scores the
survivors against your CV (free local NLTK/TF-IDF scoring by default, or an LLM
if scoring.method is llm), and writes a markdown digest of what is new.

Commands:
    python jobwatch.py run            fetch, filter, score, write digest
    python jobwatch.py rescore        re-score stored postings (local method)
    python jobwatch.py digest         rebuild the digest from what is stored
    python jobwatch.py list           show stored jobs
    python jobwatch.py mark ID STATE  STATE: saved | applied | ignored | new
"""
from __future__ import annotations

import argparse
import dataclasses
import datetime as dt
import hashlib
import html
import json
import logging
import os
import re
import sqlite3
import sys
import time
from pathlib import Path

import requests
import yaml

log = logging.getLogger("jobwatch")

UA = "jobwatch/0.1 (personal job-search tool)"
TIMEOUT = 30
ANTHROPIC_URL = "https://api.anthropic.com/v1/messages"

DEFAULTS = {
    "db": "jobwatch.sqlite",
    "cv_file": "cv.txt",
    "digest_dir": "digests",
    "request_delay_seconds": 0.5,
    "language_filter": "hard",  # hard: drop jobs with a hard language blocker; soft: keep but flag; off
    "accept_unknown_location": True,
    "llm": {
        "enabled": True,
        "model": "claude-sonnet-5-5",
        "max_per_run": 30,
        "min_keyword_score": 10,
    },
    "scoring": {
        "method": "local",  # local: free, offline (NLTK stemming + TF-IDF); llm: Anthropic API
        "apply_at": 55,
        "skip_below": 25,
        "title_penalties": {},
        "watch_terms": {},
    },
    "notify": {},
    "remotive": {"enabled": False, "categories": ["devops", "data"]},
    "companies": [],
    "companies_files": [],
    "profile": {"notes": ""},
    "titles": {"target": [], "exclude": []},
    "locations": {"accept": [], "remote_tokens": ["remote"], "reject": [], "hard_reject": [], "reject_text": []},
    "languages": {"not_fluent": []},
    "skills": {},
}


# --------------------------------------------------------------------------
# data model and helpers
# --------------------------------------------------------------------------
@dataclasses.dataclass
class Job:
    source: str
    company: str
    ext_id: str
    title: str
    location: str
    url: str
    description: str = ""
    compensation: str = ""
    posted: str = ""

    @property
    def key(self) -> str:
        return f"{self.source}:{self.company}:{self.ext_id}"

    @property
    def short_id(self) -> str:
        return hashlib.sha1(self.key.encode()).hexdigest()[:8]


_TAG = re.compile(r"<[^>]+>")


def strip_html(s: str | None) -> str:
    s = html.unescape(s or "")
    s = re.sub(r"</(p|li|div|h\d)>|<br\s*/?>", "\n", s, flags=re.I)
    s = _TAG.sub("", s)
    s = html.unescape(s)
    s = re.sub(r"[ \t]+", " ", s)
    return re.sub(r"\n\s*\n+", "\n\n", s).strip()


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="microseconds")


def deep_merge(base: dict, extra: dict) -> dict:
    out = dict(base)
    for k, v in (extra or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def load_config(path: str) -> dict:
    raw = yaml.safe_load(Path(path).read_text(encoding="utf-8")) or {}
    cfg = deep_merge(DEFAULTS, raw)
    # extra company lists: companies_files: [companies_suggested.yaml]
    seen = {(c["source"], c["slug"]) for c in cfg["companies"]}
    for f in cfg.get("companies_files") or []:
        p = Path(f) if Path(f).is_absolute() else Path(path).resolve().parent / f
        extra = (yaml.safe_load(p.read_text(encoding="utf-8")) or {}).get("companies", [])
        for c in extra:
            if (c["source"], c["slug"]) not in seen:
                seen.add((c["source"], c["slug"]))
                cfg["companies"].append(c)
    return cfg


def word_in(text: str, token: str) -> bool:
    """Whole-word / whole-phrase match, case-insensitive."""
    return re.search(r"(?<!\w)" + re.escape(token.lower()) + r"(?!\w)", text.lower()) is not None


def money(lo, hi, cur, interval="") -> str:
    if lo is None and hi is None:
        return ""
    parts = [f"{int(x):,}" for x in (lo, hi) if x is not None]
    s = " - ".join(parts) + (f" {cur}" if cur else "")
    return s + (f" / {interval}" if interval else "")


# --------------------------------------------------------------------------
# fetchers (public job feeds)
# --------------------------------------------------------------------------
def get_json(url: str, params: dict | None = None):
    r = requests.get(
        url, params=params, headers={"User-Agent": UA, "Accept": "application/json"}, timeout=TIMEOUT
    )
    r.raise_for_status()
    return r.json()


def fetch_greenhouse(slug: str) -> list[Job]:
    data = get_json(f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs", {"content": "true"})
    jobs = []
    for j in data.get("jobs", []):
        comp = ""
        ranges = j.get("pay_input_ranges") or []
        if ranges:
            r0 = ranges[0]
            comp = money(
                (r0.get("min_cents") or 0) / 100 or None,
                (r0.get("max_cents") or 0) / 100 or None,
                r0.get("currency_type", ""),
            )
        jobs.append(
            Job(
                source="greenhouse",
                company=slug,
                ext_id=str(j["id"]),
                title=j.get("title", ""),
                location=(j.get("location") or {}).get("name", ""),
                url=j.get("absolute_url", ""),
                description=strip_html(j.get("content")),
                compensation=comp,
                posted=j.get("updated_at", ""),
            )
        )
    return jobs


def fetch_ashby(slug: str) -> list[Job]:
    data = get_json(
        f"https://api.ashbyhq.com/posting-api/job-board/{slug}", {"includeCompensation": "true"}
    )
    jobs = []
    for j in data.get("jobs", []):
        if j.get("isListed") is False:
            continue
        locs = [j.get("location") or ""]
        for sec in j.get("secondaryLocations") or []:
            locs.append(sec.get("location", "") if isinstance(sec, dict) else str(sec))
        if j.get("isRemote"):
            locs.append("Remote")
        comp = (j.get("compensation") or {}).get("compensationTierSummary", "") or ""
        jobs.append(
            Job(
                source="ashby",
                company=slug,
                ext_id=str(j["id"]),
                title=j.get("title", ""),
                location="; ".join(x for x in locs if x),
                url=j.get("jobUrl") or j.get("applyUrl", ""),
                description=j.get("descriptionPlain") or strip_html(j.get("descriptionHtml")),
                compensation=comp,
                posted=j.get("publishedAt", ""),
            )
        )
    return jobs


def fetch_lever(slug: str, region: str = "") -> list[Job]:
    host = "api.eu.lever.co" if region == "eu" else "api.lever.co"
    data = get_json(f"https://{host}/v0/postings/{slug}", {"mode": "json"})
    jobs = []
    for j in data:
        cats = j.get("categories") or {}
        locs = cats.get("allLocations") or [cats.get("location") or ""]
        loc = "; ".join(x for x in locs if x)
        if j.get("workplaceType") == "remote":
            loc = (loc + "; Remote").strip("; ")
        desc = j.get("descriptionPlain") or strip_html(j.get("description"))
        for lst in j.get("lists") or []:
            desc += "\n\n" + (lst.get("text") or "") + "\n" + strip_html(lst.get("content"))
        sr = j.get("salaryRange") or {}
        comp = money(sr.get("min"), sr.get("max"), sr.get("currency", ""), sr.get("interval", ""))
        jobs.append(
            Job(
                source="lever",
                company=slug,
                ext_id=str(j["id"]),
                title=j.get("text", ""),
                location=loc,
                url=j.get("hostedUrl", ""),
                description=desc.strip(),
                compensation=comp,
                posted=str(j.get("createdAt", "")),
            )
        )
    return jobs


def fetch_remotive(category: str) -> list[Job]:
    data = get_json("https://remotive.com/api/remote-jobs", {"category": category})
    jobs = []
    for j in data.get("jobs", []):
        jobs.append(
            Job(
                source="remotive",
                company=j.get("company_name", "unknown"),
                ext_id=str(j["id"]),
                title=j.get("title", ""),
                location=f"Remote; {j.get('candidate_required_location', '')}".strip("; "),
                url=j.get("url", ""),
                description=strip_html(j.get("description")),
                compensation=j.get("salary", "") or "",
                posted=j.get("publication_date", ""),
            )
        )
    return jobs


def fetch_company(entry: dict) -> list[Job]:
    src, slug = entry["source"], entry["slug"]
    if src == "greenhouse":
        return fetch_greenhouse(slug)
    if src == "ashby":
        return fetch_ashby(slug)
    if src == "lever":
        return fetch_lever(slug, entry.get("region", ""))
    raise ValueError(f"unknown source {src!r}")


# --------------------------------------------------------------------------
# filters
# --------------------------------------------------------------------------
WEAK_LANG_WORDS = r"excellent|strong|professional|working|written and spoken|spoken and written"
STRONG_LANG_WORDS = r"fluent|fluency|native|proficien\w*|business[\s-]level|command of"
SOFTENERS = re.compile(
    r"\b(plus|bonus|nice to have|preferred|advantage|asset|beneficial|desirable|welcome)\b", re.I
)


def language_blockers(text: str, languages: list[str]) -> list[dict]:
    """Find language requirements I can't meet. severity is 'hard' or 'soft'."""
    found = []
    for lang in languages:
        L = re.escape(lang)
        patterns = [
            (rf"\b{L}\b[\s-]*(speaking|speaker)", "hard"),
            (rf"\b({STRONG_LANG_WORDS})\b[^.\n]{{0,40}}\b{L}\b", "hard"),
            (rf"\b{L}\b[^.\n]{{0,30}}\b(required|mandatory|a must|essential|is needed)\b", "hard"),
            (rf"\b({WEAK_LANG_WORDS})\b[^.\n]{{0,40}}\b{L}\b", "soft"),
        ]
        for pat, sev in patterns:
            m = re.search(pat, text, re.I)
            if not m:
                continue
            lo, hi = max(0, m.start() - 30), min(len(text), m.end() + 40)
            context = text[lo:hi]
            if sev == "hard" and SOFTENERS.search(context):
                sev = "soft"
            found.append({"lang": lang, "severity": sev, "snippet": " ".join(text[m.start():m.end()].split())})
            break
    return found


def norm_company(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (name or "").lower())


def company_excluded(company: str, cfg: dict) -> bool:
    banned = {norm_company(x) for x in (cfg.get("exclude_companies") or [])}
    return norm_company(company) in banned


def check_filters(job: Job, cfg: dict) -> tuple[str | None, list[dict]]:
    """Return (reason_to_drop or None, language flags)."""
    if company_excluded(job.company, cfg):
        return "company excluded", []
    title = job.title
    for x in cfg["titles"]["exclude"]:
        if word_in(title, x):
            return f"title excluded ({x})", []
    if cfg["titles"]["target"] and not any(word_in(title, x) for x in cfg["titles"]["target"]):
        return "title not a target", []

    loc = job.location or ""
    L = cfg["locations"]
    if loc.strip():
        hard = next((x for x in L.get("hard_reject", []) if word_in(loc, x)), None)
        if hard:  # a hard-reject country anywhere in the location wins, even with remote or an accepted city
            return f"location (hard reject: {hard})", []
        accepted = any(word_in(loc, x) for x in L["accept"])
        remote = any(word_in(loc, x) for x in L["remote_tokens"])
        rejected = any(word_in(loc, x) for x in L["reject"])
        if not (accepted or (remote and not rejected)):
            return "location", []
    elif not cfg["accept_unknown_location"]:
        return "location unknown", []

    text_rules = cfg["locations"].get("reject_text", [])
    if text_rules:
        body = f"{job.title}\n{job.description}"
        hit = next((x for x in text_rules if word_in(body, x)), None)
        if hit:
            return f"location text ({hit})", []

    flags = language_blockers(f"{job.title}\n{job.description}", cfg["languages"]["not_fluent"])
    if cfg["language_filter"] == "hard":
        hard = [f for f in flags if f["severity"] == "hard"]
        if hard:
            return f"language ({hard[0]['lang']})", flags
    return None, flags


def keyword_score(job: Job, skills: dict) -> int:
    if not skills:
        return 0
    text = f"{job.title}\n{job.description}"
    total = sum(skills.values()) or 1
    hit = sum(w for k, w in skills.items() if word_in(text, k))
    return round(100 * hit / total)


# --------------------------------------------------------------------------
# LLM scoring
# --------------------------------------------------------------------------
SYSTEM_PROMPT = """You assess job postings against a candidate's CV. Be honest and conservative.
Judge level, hard requirements, language, location, and people-management expectations.
Never invent anything about the candidate that is not in the CV.
Reply with JSON only, no prose, in exactly this shape:
{"score": <0-100 fit>, "verdict": "apply" | "maybe" | "skip",
 "why": "<one or two sentences>",
 "matches": ["<up to 5 concrete matches>"],
 "gaps": ["<up to 5 concrete gaps>"],
 "blockers": ["<hard requirements the CV does not meet; empty list if none>"]}
Use 'skip' when a hard blocker exists or the level is clearly out of reach."""


def redact_contact(cv: str) -> str:
    cv = re.sub(r"[\w.+-]+@[\w-]+\.[\w.-]+", "[email]", cv)
    cv = re.sub(r"\+?\d[\d\s().-]{8,}\d", "[phone]", cv)
    return cv


def extract_json(text: str) -> dict:
    a, b = text.find("{"), text.rfind("}")
    if a == -1 or b == -1:
        raise ValueError("no JSON object in model reply")
    return json.loads(text[a : b + 1])


def call_llm(cfg: dict, cv: str, job: Job) -> dict:
    key = os.environ.get("ANTHROPIC_API_KEY", "")
    if not key:
        raise RuntimeError("ANTHROPIC_API_KEY not set")
    user = (
        f"CANDIDATE PREFERENCES:\n{cfg['profile'].get('notes', '').strip()}\n\n"
        f"CV:\n{cv}\n\n"
        f"JOB: {job.company} | {job.title}\nLocation: {job.location}\n"
        f"Compensation: {job.compensation or 'not stated'}\n\n"
        f"DESCRIPTION:\n{job.description[:6000]}"
    )
    body = {
        "model": cfg["llm"]["model"],
        "max_tokens": 700,
        "system": SYSTEM_PROMPT,
        "messages": [{"role": "user", "content": user}],
    }
    headers = {"x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json"}
    last = None
    for attempt in range(3):
        try:
            r = requests.post(ANTHROPIC_URL, headers=headers, json=body, timeout=90)
            if r.status_code in (429, 500, 502, 503, 529):
                last = RuntimeError(f"HTTP {r.status_code}")
                time.sleep(2 ** attempt * 2)
                continue
            r.raise_for_status()
            text = "".join(b.get("text", "") for b in r.json().get("content", []) if b.get("type") == "text")
            out = extract_json(text)
            out["score"] = int(out.get("score", 0))
            return out
        except (requests.RequestException, ValueError, KeyError) as e:
            last = e
            time.sleep(2 ** attempt)
    raise RuntimeError(f"LLM scoring failed: {last}")


# --------------------------------------------------------------------------
# storage
# --------------------------------------------------------------------------
SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    key TEXT PRIMARY KEY,
    short_id TEXT,
    source TEXT, company TEXT, title TEXT, location TEXT, url TEXT,
    description TEXT, compensation TEXT, posted TEXT,
    first_seen TEXT, last_seen TEXT,
    status TEXT DEFAULT 'open', closed_at TEXT,
    filtered_reason TEXT, lang_flags TEXT,
    keyword_score INTEGER DEFAULT 0,
    llm_score INTEGER, verdict TEXT, analysis TEXT,
    user_state TEXT DEFAULT 'new'
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
"""


def open_db(path: str) -> sqlite3.Connection:
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    db.executescript(SCHEMA)
    return db


def meta_get(db, k, default=None):
    r = db.execute("SELECT v FROM meta WHERE k=?", (k,)).fetchone()
    return r["v"] if r else default


def meta_set(db, k, v):
    db.execute("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, v))


def evaluate_and_store(db, job: Job, cfg: dict, ts: str) -> bool:
    """Insert a new job (with filter results) or touch an existing one. Returns True if new."""
    row = db.execute("SELECT status FROM jobs WHERE key=?", (job.key,)).fetchone()
    if row:
        db.execute(
            "UPDATE jobs SET last_seen=?, status='open', closed_at=NULL, title=?, location=?, url=?, "
            "description=?, compensation=? WHERE key=?",
            (ts, job.title, job.location, job.url, job.description, job.compensation, job.key),
        )
        return False
    reason, flags = check_filters(job, cfg)
    kw = keyword_score(job, cfg["skills"])
    db.execute(
        "INSERT INTO jobs(key, short_id, source, company, title, location, url, description, compensation, "
        "posted, first_seen, last_seen, filtered_reason, lang_flags, keyword_score) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (job.key, job.short_id, job.source, job.company, job.title, job.location, job.url, job.description,
         job.compensation, job.posted, ts, ts, reason, json.dumps(flags), kw),
    )
    return True


def mark_closed(db, source: str, company: str, seen_keys: set[str], ts: str) -> int:
    rows = db.execute(
        "SELECT key FROM jobs WHERE source=? AND company=? AND status='open'", (source, company)
    ).fetchall()
    gone = [r["key"] for r in rows if r["key"] not in seen_keys]
    for k in gone:
        db.execute("UPDATE jobs SET status='closed', closed_at=? WHERE key=?", (ts, k))
    return len(gone)


# --------------------------------------------------------------------------
# run / digest
# --------------------------------------------------------------------------
def refilter(db, cfg):
    for r in db.execute("SELECT * FROM jobs WHERE status='open'").fetchall():
        job = Job(r["source"], r["company"], r["key"].split(":", 2)[2], r["title"], r["location"],
                  r["url"], r["description"], r["compensation"], r["posted"])
        reason, flags = check_filters(job, cfg)
        db.execute(
            "UPDATE jobs SET filtered_reason=?, lang_flags=?, keyword_score=? WHERE key=?",
            (reason, json.dumps(flags), keyword_score(job, cfg["skills"]), r["key"]),
        )


def fetch_all(db, cfg, ts) -> dict:
    stats = {"fetched": 0, "new": 0, "closed": 0, "failed": []}
    delay = cfg["request_delay_seconds"]
    for entry in cfg["companies"]:
        name = f"{entry['source']}:{entry['slug']}"
        try:
            jobs = fetch_company(entry)
        except Exception as e:  # network error, 404 for a wrong slug, bad JSON...
            log.warning("fetch failed for %s: %s", name, e)
            stats["failed"].append(f"{name} ({e})")
            time.sleep(delay)
            continue
        seen = set()
        for j in jobs:
            seen.add(j.key)
            stats["new"] += evaluate_and_store(db, j, cfg, ts)
        stats["fetched"] += len(jobs)
        stats["closed"] += mark_closed(db, entry["source"], entry["slug"], seen, ts)
        log.info("%s: %d jobs", name, len(jobs))
        time.sleep(delay)

    rem = cfg["remotive"]
    if rem.get("enabled"):
        for cat in rem.get("categories", []):
            try:
                jobs = fetch_remotive(cat)
            except Exception as e:
                log.warning("remotive %s failed: %s", cat, e)
                stats["failed"].append(f"remotive:{cat} ({e})")
                continue
            for j in jobs:  # no closed-detection for remotive: its feed is a partial window
                stats["new"] += evaluate_and_store(db, j, cfg, ts)
            stats["fetched"] += len(jobs)
            time.sleep(delay)
    return stats


def score_pending(db, cfg) -> int:
    llm = cfg["llm"]
    if not llm["enabled"] or not os.environ.get("ANTHROPIC_API_KEY"):
        if llm["enabled"]:
            log.info("ANTHROPIC_API_KEY not set: using keyword scores only")
        return 0
    cv_path = Path(cfg["cv_file"])
    if not cv_path.exists():
        log.warning("cv file %s not found: skipping LLM scoring", cv_path)
        return 0
    cv = redact_contact(cv_path.read_text(encoding="utf-8"))
    rows = db.execute(
        "SELECT * FROM jobs WHERE status='open' AND filtered_reason IS NULL AND analysis IS NULL "
        "AND keyword_score >= ? ORDER BY keyword_score DESC LIMIT ?",
        (llm["min_keyword_score"], llm["max_per_run"]),
    ).fetchall()
    done = 0
    for r in rows:
        job = Job(r["source"], r["company"], r["key"].split(":", 2)[2], r["title"], r["location"],
                  r["url"], r["description"], r["compensation"], r["posted"])
        try:
            res = call_llm(cfg, cv, job)
        except Exception as e:
            log.warning("scoring %s failed: %s", job.short_id, e)
            continue
        db.execute(
            "UPDATE jobs SET llm_score=?, verdict=?, analysis=? WHERE key=?",
            (res["score"], res.get("verdict", ""), json.dumps(res), r["key"]),
        )
        done += 1
    return done


def score_local(db, cfg, rescore: bool = False) -> int:
    from localscore import Scorer  # imported lazily so method: llm does not need NLTK
    cv_path = Path(cfg["cv_file"])
    if not cv_path.exists():
        log.warning("cv file %s not found: skipping scoring", cv_path)
        return 0
    cv = redact_contact(cv_path.read_text(encoding="utf-8"))
    cond = "" if rescore else " AND analysis IS NULL"
    rows = db.execute(
        "SELECT * FROM jobs WHERE status='open' AND filtered_reason IS NULL" + cond
    ).fetchall()
    if not rows:
        return 0
    corpus = [r["title"] + "\n" + (r["description"] or "") for r in
              db.execute("SELECT title, description FROM jobs").fetchall()]
    scorer = Scorer(cv, corpus, cfg)
    for r in rows:
        res = scorer.score(r["title"], r["description"] or "")
        db.execute("UPDATE jobs SET llm_score=?, verdict=?, analysis=? WHERE key=?",
                   (res["score"], res["verdict"], json.dumps(res), r["key"]))
    return len(rows)


def score_jobs(db, cfg) -> int:
    method = cfg["scoring"]["method"]
    if method == "llm":
        return score_pending(db, cfg)
    if method == "local":
        return score_local(db, cfg)
    return 0


def build_digest(db, cfg, since: str | None) -> tuple[str, int]:
    since = since or "1970-01-01T00:00:00+00:00"
    rows = db.execute(
        "SELECT * FROM jobs WHERE status='open' AND filtered_reason IS NULL AND user_state='new' "
        "AND first_seen > ? AND (verdict IS NULL OR verdict != 'skip') "
        "ORDER BY COALESCE(llm_score, keyword_score) DESC",
        (since,),
    ).fetchall()
    applied_cos = set()
    if cfg.get("exclude_applied_companies", True):
        applied_cos = {r[0] for r in db.execute("SELECT DISTINCT company FROM jobs WHERE user_state='applied'")}
    new = [r for r in rows if r["company"] not in applied_cos]
    hidden_applied = len(rows) - len(new)
    skipped = db.execute(
        "SELECT COUNT(*) c FROM jobs WHERE first_seen > ? AND verdict='skip'", (since,)
    ).fetchone()["c"]
    closed = db.execute(
        "SELECT * FROM jobs WHERE status='closed' AND closed_at > ? AND user_state IN ('saved','applied')",
        (since,),
    ).fetchall()
    reasons = db.execute(
        "SELECT filtered_reason r, COUNT(*) c FROM jobs WHERE first_seen > ? AND filtered_reason IS NOT NULL "
        "GROUP BY filtered_reason ORDER BY c DESC",
        (since,),
    ).fetchall()

    lines = [f"# Job digest {dt.date.today().isoformat()}", ""]
    lines.append(f"**{len(new)} new matches** ({skipped} more judged 'skip' by the scorer).")
    if hidden_applied:
        lines.append(f"{hidden_applied} hidden because you already applied to that company.")
    lines.append("")
    for i, r in enumerate(new, 1):
        a = json.loads(r["analysis"]) if r["analysis"] else None
        score = f"{r['llm_score']}, {r['verdict']}" if a else f"keyword {r['keyword_score']}"
        lines.append(f"### {i}. {r['title']} at {r['company']}  ({score})")
        lines.append(f"- {r['location'] or 'location not stated'} | pay: {r['compensation'] or 'not stated'} | id `{r['short_id']}`")
        lines.append(f"- {r['url']}")
        flags = json.loads(r["lang_flags"] or "[]")
        if flags:
            lines.append("- Language mentions to check: " + "; ".join(f"{f['lang']} ({f['severity']}: \"{f['snippet']}\")" for f in flags))
        if a:
            lines.append(f"- Why: {a.get('why', '')}")
            if a.get("matches"):
                lines.append("- Matches: " + "; ".join(a["matches"]))
            if a.get("gaps"):
                lines.append("- Gaps: " + "; ".join(a["gaps"]))
            if a.get("blockers"):
                lines.append("- Blockers: " + "; ".join(a["blockers"]))
        lines.append("")
    if closed:
        lines += ["## Saved or applied jobs that closed", ""]
        lines += [f"- {r['title']} at {r['company']} ({r['short_id']}), {r['url']}" for r in closed]
        lines.append("")
    if reasons:
        lines += ["## Filtered out since last digest", ""]
        lines += [f"- {r['r']}: {r['c']}" for r in reasons]
        lines.append("")
    return "\n".join(lines), len(new)


def write_digest(db, cfg) -> tuple[Path, int]:
    text, n = build_digest(db, cfg, meta_get(db, "last_digest_at"))
    outdir = Path(cfg["digest_dir"])
    outdir.mkdir(parents=True, exist_ok=True)
    path = outdir / f"{dt.date.today().isoformat()}.md"
    if path.exists():  # several runs in a day: do not overwrite earlier ones
        path = outdir / f"{dt.datetime.now().strftime('%Y-%m-%d_%H%M')}.md"
    path.write_text(text, encoding="utf-8")
    meta_set(db, "last_digest_at", now_iso())
    return path, n


def notify(cfg, message: str):
    topic = (cfg.get("notify") or {}).get("ntfy_topic")
    if not topic:
        return
    try:
        requests.post(f"https://ntfy.sh/{topic}", data=message.encode("utf-8"),
                      headers={"Title": "jobwatch"}, timeout=15)
    except requests.RequestException as e:
        log.warning("notification failed: %s", e)


def cmd_run(args, cfg):
    db = open_db(cfg["db"])
    ts = now_iso()
    if args.refilter:
        refilter(db, cfg)
    stats = fetch_all(db, cfg, ts)
    db.commit()
    scored = score_jobs(db, cfg)
    db.commit()
    path, n = write_digest(db, cfg)
    db.commit()
    print(f"fetched {stats['fetched']} postings, {stats['new']} new, {stats['closed']} closed, "
          f"{scored} scored, {len(stats['failed'])} feeds failed")
    for f in stats["failed"]:
        print(f"  failed: {f}")
    print(f"digest: {path} ({n} new matches)")
    if n:
        notify(cfg, f"{n} new job matches. Digest: {path.name}")


def cmd_rescore(args, cfg):
    db = open_db(cfg["db"])
    n = score_local(db, cfg, rescore=True)
    db.commit()
    print(f"rescored {n} postings")


def cmd_digest(args, cfg):
    db = open_db(cfg["db"])
    path, n = write_digest(db, cfg)
    db.commit()
    print(f"digest: {path} ({n} matches)")


def cmd_list(args, cfg):
    db = open_db(cfg["db"])
    q = "SELECT * FROM jobs WHERE status='open'"
    params: list = []
    if args.state:
        q += " AND user_state=?"
        params.append(args.state)
    if not args.all:
        q += " AND filtered_reason IS NULL"
    q += " ORDER BY COALESCE(llm_score, keyword_score) DESC"
    for r in db.execute(q, params):
        s = r["llm_score"] if r["llm_score"] is not None else f"kw{r['keyword_score']}"
        print(f"{r['short_id']}  {s:>5}  {r['user_state']:<8} {r['company']}: {r['title']}  [{r['location']}]")
        if args.all and r["filtered_reason"]:
            print(f"          filtered: {r['filtered_reason']}")


def cmd_mark(args, cfg):
    db = open_db(cfg["db"])
    cur = db.execute("UPDATE jobs SET user_state=? WHERE short_id=?", (args.state, args.id))
    db.commit()
    print("updated" if cur.rowcount else f"no job with id {args.id}")


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("-c", "--config", default="config.yaml")
    p.add_argument("-v", "--verbose", action="store_true")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--refilter", action="store_true", help="re-apply filters to stored open jobs first")
    r.set_defaults(fn=cmd_run)
    rs = sub.add_parser("rescore")
    rs.set_defaults(fn=cmd_rescore)
    d = sub.add_parser("digest")
    d.set_defaults(fn=cmd_digest)
    l = sub.add_parser("list")
    l.add_argument("--state", choices=["new", "saved", "applied", "ignored"])
    l.add_argument("--all", action="store_true", help="include filtered-out jobs")
    l.set_defaults(fn=cmd_list)
    m = sub.add_parser("mark")
    m.add_argument("id")
    m.add_argument("state", choices=["new", "saved", "applied", "ignored"])
    m.set_defaults(fn=cmd_mark)
    args = p.parse_args(argv)
    logging.basicConfig(level=logging.INFO if args.verbose else logging.WARNING,
                        format="%(levelname)s %(message)s", stream=sys.stderr)
    cfg = load_config(args.config)
    args.fn(args, cfg)


if __name__ == "__main__":
    main()
