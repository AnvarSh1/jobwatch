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

The original `jobwatch.py` CLI keeps a local history, applies personal filters (title, location, language), and scores postings against your CV with either a free TF-IDF scorer or an Anthropic LLM.

```bash
pip install requests pyyaml nltk
# Copy config.yaml.example → config.yaml and edit it
# Put a plain-text copy of your CV in cv.txt
python jobwatch.py run --config config.yaml
```

Commands: `run`, `rescore`, `digest`, `list`, `mark`.

The LLM scorer (`scoring.method: llm`) requires `ANTHROPIC_API_KEY` in your environment. The local scorer (`scoring.method: local`) is free and works offline.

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
