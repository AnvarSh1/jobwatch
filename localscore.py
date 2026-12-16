"""Free, offline CV-to-posting scoring. No API calls, no cost.

Uses NLTK's Porter stemmer for tokenising ("migrations" ~ "migrating" ~ "migrate") and plain
Python for the maths. Two signals are combined:

1. Skill overlap: how much of the weighted skill vocabulary a posting asks for appears in your CV.
2. TF-IDF cosine similarity between the CV and the posting, with IDF learned from all postings
   stored so far, so words every posting uses ("team", "customers") count for little.

Then rule-based penalties for seniority, people management and long experience requirements.
The result has the same shape as the LLM analysis, so digests look the same either way.
It is a ranking aid, not a judgement: it cannot understand context the way an LLM can.
"""
from __future__ import annotations

import math
import re
from collections import Counter

from nltk.stem import PorterStemmer

_stem = PorterStemmer().stem
_cache: dict[str, str] = {}

STOPWORDS = frozenset("""
a about above after again all also am an and any are as at be because been before being below
between both but by can could did do does doing down during each few for from further had has have
having he her here hers him his how i if in into is it its just me more most my no nor not now of
off on once only or other our ours out over own same she should so some such than that the their
theirs them then there these they this those through to too under until up us very was we were
what when where which while who whom why will with would you your yours etc eg ie per via within
work working role team join us ability strong experience years year including include includes
""".split())

TOKEN_RE = re.compile(r"[a-z][a-z0-9+#.\-]*[a-z0-9+#]|[a-z]", re.I)


def stem(word: str) -> str:
    s = _cache.get(word)
    if s is None:
        s = _cache[word] = _stem(word)
    return s


def tokens(text: str, keep_stop: bool = False) -> list[str]:
    out = []
    for m in TOKEN_RE.findall(text.lower()):
        for part in re.split(r"[-./]", m) if m not in ("c++", "c#") else [m]:
            if not part:
                continue
            if not keep_stop and part in STOPWORDS:
                continue
            out.append(stem(part))
    return out


def phrase_tokens(phrase: str) -> tuple[str, ...]:
    return tuple(tokens(phrase, keep_stop=True))


def contains_phrase(toks: list[str], phrase: tuple[str, ...]) -> bool:
    n = len(phrase)
    if n == 0:
        return False
    if n == 1:
        return phrase[0] in set(toks)
    return any(tuple(toks[i:i + n]) == phrase for i in range(len(toks) - n + 1))


def present(text_tokens: list[str], vocab: dict[str, float]) -> dict[str, float]:
    """Vocabulary entries (original spelling -> weight) that occur in the token list."""
    s = set(text_tokens)
    found = {}
    for term, w in vocab.items():
        p = phrase_tokens(term)
        if len(p) == 1:
            if p[0] in s:
                found[term] = w
        elif contains_phrase(text_tokens, p):
            found[term] = w
    return found


class Scorer:
    def __init__(self, cv_text: str, corpus_texts: list[str], cfg: dict):
        self.cfg = cfg
        sc = cfg.get("scoring", {})
        self.skills = {k: float(v) for k, v in (cfg.get("skills") or {}).items()}
        self.watch = {k: float(v) for k, v in (sc.get("watch_terms") or {}).items()}
        self.cv_tokens = tokens(cv_text, keep_stop=True)
        self.cv_skills = present(self.cv_tokens, {**self.skills, **self.watch})
        docs = [set(tokens(t)) for t in corpus_texts] + [set(tokens(cv_text))]
        n = len(docs)
        df = Counter(w for d in docs for w in d)
        self.idf = {w: math.log((1 + n) / (1 + c)) + 1 for w, c in df.items()}
        self.cv_vec = self._vec(tokens(cv_text))

    def _vec(self, toks: list[str]) -> dict[str, float]:
        tf = Counter(toks)
        v = {w: (1 + math.log(c)) * self.idf.get(w, math.log(1 + len(self.idf)) + 1) for w, c in tf.items()}
        norm = math.sqrt(sum(x * x for x in v.values())) or 1.0
        return {w: x / norm for w, x in v.items()}

    def cosine(self, toks: list[str]) -> float:
        v = self._vec(toks)
        small, big = (v, self.cv_vec) if len(v) < len(self.cv_vec) else (self.cv_vec, v)
        return sum(x * big.get(w, 0.0) for w, x in small.items())

    def score(self, title: str, description: str) -> dict:
        sc = self.cfg.get("scoring", {})
        text_toks = tokens(f"{title}\n{description}", keep_stop=True)
        content_toks = tokens(f"{title}\n{description}")
        # title words count double for similarity
        content_toks += tokens(title)

        job_skills = present(text_toks, {**self.skills, **self.watch})
        asked_w = sum(job_skills.values())
        have = {k: w for k, w in job_skills.items() if k in self.cv_skills}
        missing = {k: w for k, w in job_skills.items() if k not in self.cv_skills}
        have_w = sum(have.values())
        # a posting that names only one skill must not score 100%: pad the denominator
        floor = float(sc.get("skill_floor", 12))
        overlap = have_w / max(asked_w, floor)
        cos = self.cosine(content_toks)
        cos_scaled = min(1.0, cos / float(sc.get("cosine_full", 0.25)))
        wo = float(sc.get("weight_overlap", 0.6))
        raw = 100 * (wo * overlap + (1 - wo) * cos_scaled)

        blockers: list[str] = []
        penalty = 0.0
        t = title.lower()
        for word, pen in (sc.get("title_penalties") or {}).items():
            if re.search(rf"\b{re.escape(word.lower())}\b", t):
                penalty += float(pen)
                blockers.append(f"title says '{word}'")
        years = [int(m) for m in re.findall(r"(\d{1,2})\s*\+?\s*(?:years|yrs)", description.lower())]
        max_years = int(sc.get("max_years", 10))
        if years and max(years) > max_years:
            penalty += float(sc.get("years_penalty", 10))
            blockers.append(f"asks for {max(years)}+ years")
        if re.search(r"(managing|manage[sd]?) (a |the |our )?(team|people|engineers)|direct reports"
                     r"|people management|line manage", description.lower()):
            penalty += float(sc.get("management_penalty", 10))
            blockers.append("may involve managing people")
        score = max(0, min(100, round(raw - penalty)))

        hi, lo = float(sc.get("apply_at", 55)), float(sc.get("skip_below", 25))
        verdict = "apply" if score >= hi else ("skip" if score < lo else "maybe")
        if len(have) == 0 and asked_w == 0 and cos_scaled < 0.4:
            why = "No listed skills found in the posting; ranked on text similarity only."
        else:
            why = (f"Skill overlap {round(100 * overlap)}% of what it asks for, "
                   f"text similarity {round(100 * cos_scaled)}%.")
        top = lambda d: [k for k, _ in sorted(d.items(), key=lambda kv: -kv[1])][:5]
        return {"score": score, "verdict": verdict, "why": why, "matches": top(have),
                "gaps": top(missing), "blockers": blockers, "method": "local"}
