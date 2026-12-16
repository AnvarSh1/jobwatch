# JobWatch

Match your CV against live job postings from public company boards — privately, in your browser.

**Live site:** `https://YOUR-USERNAME.github.io/jobwatch/`

---

## What it does

- A GitHub Actions workflow fetches open roles daily from Greenhouse, Ashby, and Lever boards for the companies listed in `companies.json`.
- It writes a static `jobs.json` and deploys the whole `docs/` folder to GitHub Pages.
- Visitors upload their CV (PDF, DOCX, or plain text). Text extraction and TF-IDF scoring run entirely in the browser. Nothing is stored or sent anywhere.

---

## Privacy model

| What happens | Where |
|---|---|
| Fetching jobs.json | Browser → same origin only |
| CV text extraction | Browser (pdf.js / mammoth.js, vendored) |
| Scoring | Browser (scorer.js, pure JS) |
| Storage | **None** — no cookies, no localStorage, no IndexedDB |
| Analytics / tracking | **None** |

**Verify it yourself:** open DevTools → Network tab → upload your CV → you will see zero outbound requests beyond the initial `jobs.json` fetch. The Content-Security-Policy meta tag (`connect-src 'self'`) makes exfiltration impossible even if malicious code were injected.

Everything is gone on page refresh.

---

## Enabling GitHub Pages

1. Push this repository to GitHub.
2. Go to **Settings → Pages**.
3. Set **Source** to `GitHub Actions`.
4. Run the workflow once manually: **Actions → Fetch jobs and deploy → Run workflow**.
5. The site will be live at `https://YOUR-USERNAME.github.io/jobwatch/`.

---

## Adding or removing companies

Edit `companies.json` and open a pull request. Each entry has three fields:

```json
{ "source": "greenhouse", "slug": "gitlab", "name": "GitLab" }
```

| Field | Values |
|---|---|
| `source` | `greenhouse`, `ashby`, or `lever` |
| `slug` | The company slug from the job-board URL (see below) |
| `name` | Display name shown on the site |
| `region` | `eu` for Lever EU boards (optional) |

**Finding the slug:**
- Greenhouse: `boards.greenhouse.io/SLUG` or `job-boards.greenhouse.io/SLUG`
- Ashby: `jobs.ashbyhq.com/SLUG`
- Lever: `jobs.lever.co/SLUG` or `jobs.eu.lever.co/SLUG` (add `"region": "eu"`)

A wrong slug shows up under "feeds failed" in the Actions log. Remove or fix it.

---

## Running the pipeline locally

```bash
pip install requests pyyaml
python pipeline/fetch_jobs.py --verbose
# writes docs/jobs.json

# Serve locally (required — file:// won't work due to ES module CORS rules)
python -m http.server 8080 --directory docs
# open http://localhost:8080
```

---

## Self-hosted CLI tool

`jobwatch.py` keeps a local SQLite history of every posting it has seen, applies your personal filters (title, location, language), scores surviving postings against your CV, and writes a dated Markdown digest of what is new since the last run.

### 1 · Prerequisites

- Python 3.9 or later
- pip

### 2 · Install

```bash
# Clone (or download) the repo
git clone https://github.com/YOUR-USERNAME/jobwatch.git
cd jobwatch

# Create and activate a virtual environment (recommended)
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate

# Install dependencies
pip install -r requirements.txt
```

`requirements.txt` installs `requests`, `PyYAML`, and `nltk` (used by the local scorer).
No NLTK data download is needed — only the built-in `PorterStemmer` is used.

### 3 · Configure

```bash
cp config.yaml.example config.yaml
```

Open `config.yaml` and edit the sections that apply to you:

| Section | What to change |
|---|---|
| `profile.notes` | Your location, target roles, remote/hybrid preference |
| `titles.target` | Job titles to keep (all others are filtered out) |
| `titles.exclude` | Titles to always drop (intern, director, …) |
| `locations.accept` | Cities and regions you will work in |
| `locations.hard_reject` | Countries to always drop, even when "Remote" is also listed |
| `languages.not_fluent` | Languages you can't work in — hard requirements drop the posting |
| `skills` | Your technical skills and how important each one is (1–5) |
| `companies` | Companies to watch (or use `companies_files: [companies.json]`) |

> **Tip:** start with `scoring.method: local` (free, offline). Switch to `llm` once you are happy with the filters — it gives much richer explanations but costs a few cents per run.

### 4 · Add your CV

Export your CV as plain text and save it as `cv.txt` in the repo root.

```bash
# From a DOCX file (requires python-docx):
pip install python-docx
python -c "
import docx, pathlib
doc = docx.Document('cv.docx')
pathlib.Path('cv.txt').write_text('\n'.join(p.text for p in doc.paragraphs))
"

# From a PDF (requires pdfminer.six):
pip install pdfminer.six
python -m pdfminer.tools.pdf2txt cv.pdf > cv.txt

# Or just open your CV, select all, paste into cv.txt.
```

`cv.txt` is in `.gitignore` and will never be committed.

### 5 · Run

```bash
# Fetch all companies, filter, score, write a digest
python jobwatch.py run

# More verbose output
python jobwatch.py run --verbose

# Re-apply filters to already-stored jobs (use after editing config.yaml filters)
python jobwatch.py run --refilter
```

The first run fetches every company in your config and may take a minute or two.
Subsequent runs are faster — only new and changed postings are processed.

### 6 · Read the digest

Digests are written to `digests/YYYY-MM-DD.md`. Each entry shows:

- Title, company, location, pay (if listed)
- Score and verdict (`apply` / `maybe`)
- Matching skills found in your CV
- Gaps (skills the posting asks for that aren't in your CV)
- Language mentions to check (soft-flagged only — hard blocks are filtered out)

### 7 · Track applications

```bash
# List new matches
python jobwatch.py list

# List everything including filtered-out postings
python jobwatch.py list --all

# Mark a posting (use the 8-char id shown in `list`)
python jobwatch.py mark a1b2c3d4 saved
python jobwatch.py mark a1b2c3d4 applied
python jobwatch.py mark a1b2c3d4 ignored
```

Companies you mark as `applied` are hidden from future digests
(controlled by `exclude_applied_companies: true` in config.yaml).

### 8 · Rebuild the digest without re-fetching

```bash
python jobwatch.py digest
```

### 9 · LLM scoring (optional)

Set `scoring.method: llm` in `config.yaml`, then set your API key:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
python jobwatch.py run
```

The LLM reads your CV and each posting and returns a structured assessment with matches, gaps, and blockers. `max_per_run` (default 30) caps the number of API calls per run. `min_keyword_score` (default 10) skips the LLM for postings that barely mention your skills.

Models: `claude-haiku-5-5` is fast and cheap; `claude-sonnet-5-5` gives higher-quality explanations. See [Claude pricing](https://www.anthropic.com/pricing) — a typical run costs under $0.10 with Haiku.

### 10 · Re-score stored postings

After updating `config.yaml` skills or switching scoring methods:

```bash
python jobwatch.py rescore
```

### 11 · Notifications (optional)

[ntfy.sh](https://ntfy.sh) sends a push notification to your phone when new matches are found. No account is needed.

```yaml
# in config.yaml
notify:
  ntfy_topic: my-secret-jobwatch-topic   # pick a unique name
```

Install the ntfy app and subscribe to the same topic.

---

## Running the tests

```bash
# Python tests (jobwatch.py + localscore.py)
pip install requests pyyaml nltk
python -m unittest -v

# JavaScript scoring tests (scorer.js)
node test_scorer.mjs
```

---

## Repository layout

```
├── .github/workflows/fetch.yml   # daily fetch + GitHub Pages deploy
├── docs/                         # GitHub Pages root
│   ├── index.html
│   ├── app.js                    # UI logic
│   ├── scorer.js                 # TF-IDF scoring module (swappable)
│   ├── cv-parser.js              # CV text extraction
│   ├── style.css
│   └── vendor/                   # pdf.js + mammoth.js (vendored ESM)
├── pipeline/
│   ├── fetch_jobs.py             # fetcher → jobs.json (no personal data)
│   └── requirements.txt
├── companies.json                # public company list — edit to add companies
├── jobwatch.py                   # CLI tool
├── localscore.py                 # offline TF-IDF scorer for the CLI
├── test_jobwatch.py              # Python tests
└── test_scorer.mjs               # Node tests for scorer.js
```

---

## Scoring algorithm

The browser scorer (`scorer.js`) is a simplified TF-IDF implementation:

1. **Skill overlap** — how much of a configurable skill vocabulary the posting asks for appears in your CV (weighted by skill importance).
2. **Cosine similarity** — TF-IDF vectors of your CV and the job description, with IDF learned from all loaded postings.

The two signals are blended (60% skill overlap, 40% cosine). Results are shown with the top matching terms and gaps so the score is not a black box.

The scoring module is designed to be swapped out: replace `buildScorer` in `scorer.js` with one backed by in-browser embeddings (e.g. transformers.js) without touching any other file.

---

## Acknowledgements

Company list seeded from [ConorsCode/open-jobs-data](https://github.com/ConorsCode/open-jobs-data) (MIT licence).
