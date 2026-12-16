#!/usr/bin/env python3
"""Fetch job postings from public boards and write a static jobs.json.

This script has no personal filters, no scoring, and no personal config.
It reads companies.json, fetches every company's public job board, and
writes docs/jobs.json for the static web UI.

Usage:
    python pipeline/fetch_jobs.py
    python pipeline/fetch_jobs.py --companies companies.json --out docs/jobs.json

Requires: requests (pip install requests)
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import logging
import sys
import time
from pathlib import Path

# Reuse fetchers from the parent directory's jobwatch.py.
# When run from the repo root (or via GitHub Actions), sys.path lets us import it.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import jobwatch as jw

log = logging.getLogger("fetch_jobs")

DESC_MAX_CHARS = 600  # trimmed description length stored in jobs.json


def _is_remote(location: str) -> bool:
    loc = location.lower()
    return any(t in loc for t in ("remote", "anywhere", "distributed"))


def _normalise(job: jw.Job, company_name: str) -> dict:
    desc = job.description or ""
    if len(desc) > DESC_MAX_CHARS:
        # Trim at a word boundary
        desc = desc[:DESC_MAX_CHARS].rsplit(" ", 1)[0] + "…"
    posted = job.posted or ""
    # Normalise millisecond epoch timestamps (Lever uses them)
    if posted.isdigit() and len(posted) >= 10:
        try:
            posted = dt.datetime.fromtimestamp(int(posted) / 1000, tz=dt.timezone.utc).date().isoformat()
        except (ValueError, OSError):
            posted = ""
    # Strip time component from ISO timestamps for display
    if "T" in posted:
        posted = posted.split("T")[0]
    return {
        "id": job.short_id,
        "source": job.source,
        "slug": job.company,
        "company": company_name,
        "title": job.title,
        "location": job.location or "",
        "remote": _is_remote(job.location or ""),
        "url": job.url,
        "posted": posted,
        "desc": desc,
    }


def fetch_all(companies: list[dict], delay: float = 0.5) -> tuple[list[dict], list[str]]:
    jobs: list[dict] = []
    failed: list[str] = []
    seen_ids: set[str] = set()

    for entry in companies:
        label = f"{entry['source']}:{entry['slug']}"
        try:
            raw_jobs = jw.fetch_company(entry)
        except Exception as exc:
            log.warning("FAILED %s — %s", label, exc)
            failed.append(f"{label}: {exc}")
            time.sleep(delay)
            continue

        count = 0
        for job in raw_jobs:
            norm = _normalise(job, entry.get("name") or entry["slug"])
            if norm["id"] not in seen_ids:
                seen_ids.add(norm["id"])
                jobs.append(norm)
                count += 1

        log.info("OK     %s — %d jobs", label, count)
        time.sleep(delay)

    return jobs, failed


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--companies", default="companies.json", help="path to companies.json")
    p.add_argument("--out", default="docs/jobs.json", help="output path for jobs.json")
    p.add_argument("--delay", type=float, default=0.5, help="seconds between requests")
    p.add_argument("-v", "--verbose", action="store_true")
    args = p.parse_args()

    logging.basicConfig(
        level=logging.INFO if args.verbose else logging.WARNING,
        format="%(levelname)s %(message)s",
        stream=sys.stderr,
    )

    companies_path = Path(args.companies)
    if not companies_path.exists():
        sys.exit(f"companies file not found: {companies_path}")

    companies = json.loads(companies_path.read_text(encoding="utf-8"))
    log.info("Loaded %d companies", len(companies))

    jobs, failed = fetch_all(companies, delay=args.delay)

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    payload = {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "job_count": len(jobs),
        "company_count": len({j["slug"] for j in jobs}),
        "jobs": jobs,
    }
    out_path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    print(f"Wrote {len(jobs)} jobs from {len(companies)} companies to {out_path}")
    if failed:
        print(f"WARNING: {len(failed)} feeds failed (stale slugs — fix or remove from companies.json):")
        for f in failed:
            print(f"  {f}")
        # Exit 0 so CI always produces a deployable jobs.json even with partial failures.
        # GitHub Actions will show the warning lines above in the step log.


if __name__ == "__main__":
    main()
