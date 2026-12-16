<p align="center">
  <img src="docs/favicon.svg" width="56" height="56" alt="JobWatch logo">
</p>

<h1 align="center">JobWatch</h1>

<p align="center">
  Match your CV against 9 000+ live job postings from 100+ tech companies.<br>
  TF-IDF scoring runs entirely in your browser — your CV never leaves your device.
</p>

<p align="center">
  <a href="https://anvarsh1.github.io/jobwatch/"><strong>→ Open the live site</strong></a>
  &nbsp;·&nbsp;
  <a href="#running-the-pipeline-locally">Run locally</a>
  &nbsp;·&nbsp;
  <a href="#self-hosted-cli-tool">CLI tool</a>
  &nbsp;·&nbsp;
  <a href="#adding-or-removing-companies">Add a company</a>
</p>

---

## How it works

| Step | Where it runs |
|---|---|
| Fetch open roles from Greenhouse / Ashby / Lever | GitHub Actions, daily at 06:00 UTC |
| Write `docs/jobs.json`, deploy `docs/` to Pages | GitHub Actions |
| CV text extraction (PDF, DOCX, plain text) | Your browser — pdf.js / mammoth.js, vendored |
| TF-IDF scoring against all postings | Your browser — `scorer.js`, pure JS |
| Any kind of storage or analytics | **None** — no cookies, no localStorage, nothing |

**Verify it yourself:** DevTools → Network → upload your CV → zero outbound requests beyond the initial `jobs.json` fetch. The `Content-Security-Policy` header (`connect-src 'self'`) makes exfiltration structurally impossible. Everything is gone on page refresh.

---

## Enabling GitHub Pages (first-time setup)

1. Push this repo to GitHub.
2. **Settings → Pages → Source → GitHub Actions.**
3. **Actions → Fetch jobs and deploy → Run workflow.**
4. Site goes live at `https://<your-username>.github.io/jobwatch/`.

---

## Adding or removing companies

Edit `companies.json` and open a pull request. Each entry:

```json
{ "source": "greenhouse", "slug": "gitlab", "name": "GitLab" }
```

| Field | Values |
|---|---|
| `source` | `greenhouse`, `ashby`, or `lever` |
| `slug` | Company slug from the job-board URL |
| `name` | Display name shown on the site |
| `region` | `eu` for Lever EU boards (optional) |

**Finding the slug:**
- Greenhouse: `boards.greenhouse.io/SLUG`
- Ashby: `jobs.ashbyhq.com/SLUG`
- Lever: `jobs.lever.co/SLUG` · EU: `jobs.eu.lever.co/SLUG` (add `"region": "eu"`)

A wrong slug shows up under "feeds failed" in the Actions log. Remove or fix it.

---

## Running the pipeline locally

```bash
pip install requests pyyaml
python pipeline/fetch_jobs.py --verbose
# writes docs/jobs.json

# Serve locally (file:// won't work — ES modules need a real server)
python -m http.server 8080 --directory docs
# open http://localhost:8080
```

---

## Self-hosted CLI tool

`jobwatch.py` keeps a local SQLite history of every posting it has seen, applies your personal filters (title, location, language), scores surviving postings against your CV, and writes a dated Markdown digest of what is new since the last run.

### 1 · Install

```bash
git clone https://github.com/AnvarSh1/jobwatch.git
cd jobwatch

python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate

pip install -r requirements.txt
```

### 2 · Configure

```bash
cp config.yaml.example config.yaml
```

| Section | What to set |
|---|---|
| `profile.notes` | Location, target roles, remote/hybrid preference |
| `titles.target` | Job titles to keep (all others are filtered out) |
| `titles.exclude` | Titles to always drop (intern, director, …) |
| `locations.accept` | Cities and regions you will work in |
| `locations.hard_reject` | Countries to drop even when "Remote" is also listed |
| `languages.not_fluent` | Languages you can't work in (hard-blocks the posting) |
| `skills` | Technical skills and importance weights (1–5) |

> **Tip:** start with `scoring.method: local` (free, offline). Switch to `llm` once filters are tuned — richer explanations, costs a few cents per run.

### 3 · Add your CV

Save your CV as plain text at `cv.txt` in the repo root (`cv.txt` is in `.gitignore`).

```bash
# From DOCX:
pip install python-docx
python -c "import docx,pathlib; pathlib.Path('cv.txt').write_text('\n'.join(p.text for p in docx.Document('cv.docx').paragraphs))"

# From PDF:
pip install pdfminer.six
python -m pdfminer.tools.pdf2txt cv.pdf > cv.txt
```

### 4 · Run

```bash
python jobwatch.py run           # fetch, filter, score, write digest
python jobwatch.py run --verbose
python jobwatch.py run --refilter   # re-apply filters without re-fetching
```

### 5 · Read the digest

Digests are written to `digests/YYYY-MM-DD.md`. Each entry shows title, company, location, score, verdict (`apply` / `maybe`), matching skills, and gaps.

### 6 · Track applications

```bash
python jobwatch.py list                       # new matches
python jobwatch.py list --all                 # everything including filtered out
python jobwatch.py mark a1b2c3d4 applied      # hide from future digests
python jobwatch.py mark a1b2c3d4 saved
python jobwatch.py mark a1b2c3d4 ignored
```

### 7 · LLM scoring (optional)

Set `scoring.method: llm` in `config.yaml`:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
python jobwatch.py run
```

`claude-haiku-5-5` is fast and cheap; `claude-sonnet-5-5` gives higher-quality explanations. A typical run costs under $0.10 with Haiku. `max_per_run` (default 30) caps API calls per run.

### 8 · Push notifications (optional)

[ntfy.sh](https://ntfy.sh) — no account needed.

```yaml
# config.yaml
notify:
  ntfy_topic: my-secret-jobwatch-topic
```

Install the ntfy app, subscribe to the same topic.

---

## Scoring algorithm

The browser scorer (`scorer.js`) blends two signals:

1. **Skill overlap (60%)** — how much of a 90-term skill vocabulary the posting requests appears in your CV, weighted by skill importance.
2. **Cosine similarity (40%)** — TF-IDF vectors of your CV and the job description, with IDF learned from all loaded postings.

Results show top matching terms and gaps so the score is not a black box. The module is designed to be swapped: replace `Scorer` in `scorer.js` with one backed by in-browser embeddings (e.g. transformers.js) without touching any other file.

---

## Repository layout

```
├── .github/workflows/fetch.yml   # daily fetch + GitHub Pages deploy
├── docs/                         # GitHub Pages root
│   ├── index.html
│   ├── app.js                    # UI logic
│   ├── scorer.js                 # TF-IDF scoring (swappable)
│   ├── cv-parser.js              # CV text extraction
│   ├── style.css
│   ├── favicon.svg               # eye logo, auto dark/light
│   └── vendor/                   # pdf.js + mammoth.js (vendored ESM)
├── pipeline/
│   └── fetch_jobs.py             # fetcher → jobs.json
├── companies.json                # company list — edit to add/remove
├── jobwatch.py                   # CLI tool
├── localscore.py                 # offline TF-IDF scorer for CLI
├── test_jobwatch.py              # Python tests
└── test_scorer.mjs               # Node tests for scorer.js
```

---

## Running the tests

```bash
# Python
pip install requests pyyaml nltk
python -m unittest -v

# JavaScript
node test_scorer.mjs
```

---

## Acknowledgements

Company list seeded from [ConorsCode/open-jobs-data](https://github.com/ConorsCode/open-jobs-data) (MIT licence).
