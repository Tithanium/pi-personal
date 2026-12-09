---
name: biblio
description: Load bibliographic documents (PDF + extracted text + verified BibTeX) for a literature search. Base circuit = Beluga, the UGA library portal (Primo VE) — search the catalogue, resolve each record through the Alma link resolver and the UGA institutional proxy (EZproxy), so subscribed content downloads legally without credentials. DOI discovery queries Crossref then OpenAlex/PubMed/Semantic Scholar (Google Scholar needs a real browser and is reported blocked), and the only fallback is green open access through Unpaywall: a record that neither the licence nor green OA serves is reported as missing. No unlicensed full-text source is ever contacted, suggested or added. Use when asked to find, verify, download, cite or read papers/articles for a research topic.
---
# Biblio research must be performed by a subagent to reduce context overload

# biblio — institutional Beluga first, then DOI discovery, then green open access only

Script: `scripts/biblio.py` (Python 3 + `requests`; `pdftotext` from MiKTeX). Config:
`config.json` (shareable defaults: `institution`, `doi_engines`, `default_dir`) **merged with
`config.local.json`** (git-ignored, personal: `email`). `config.local.json` holds the real contact
address `your.name@example.org` for the Crossref/OpenAlex polite pool — never
commit it (`.gitignore` already covers `config.local.json`, `__pycache__/`, `*.pyc`). Without it the
`mailto` parameter is simply omitted.

## Commands

```powershell
$B = "$HOME\.pi\agent\skills\biblio\scripts\biblio.py"
$INBOX = "C:\Users\connessn\Datas\02_RECHERCHE\00_Biblio\Fetched_auto"   # dispatch inbox

python $B doi   "<full citation>"                       # -> DOI + ranked candidates (JSON)
python $B get   "<full citation>" -n 1 -d $INBOX        # DOI -> beluga -> institutional PDF
python $B search "sujet" -n 20 -o "C:\Users\connessn\Biblio\<sujet>"   # refs.json/.csv/.bib
python $B fetch  "C:\Users\connessn\Biblio\<sujet>"                    # PDFs + .bib + fetch_report.json
python $B bib    "C:\Users\connessn\Biblio\<sujet>"                    # (re)build the .bib files
python $B bib    "C:\Users\connessn\Biblio\<sujet>" --fix-doi "STEM=10.XXXX/yyyy"  # unblock a ref
python $B text   "C:\Users\connessn\Biblio\<sujet>"                    # *.txt (read these)
python $B all   "sujet" -n 10 -d "C:\Users\connessn\Biblio\<sujet>"
```

Then read `<folder>\*.txt` or `refs.json` with the `read` tool — do not re-search the web.

## Service surface

**Catalogue = Primo VE**: `https://beluga.univ-grenoble-alpes.fr`, `vid=33UGRENOBLE_INST:UGrenoble`,
`inst=33UGRENOBLE_INST`. Anonymous public API:
`GET /primaws/rest/pub/pnxs?...&q=any,contains,<q>` → `info.total`, `docs[].pnx`
(title, `addata.doi`, `control.recordid`, `context` = `L` local / `PC` Primo Central);
detail `GET /primaws/rest/pub/pnxs/{context}/{recordid}` → `delivery.almaOpenurl`.
A raw DOI is itself a valid Primo query, which bridges DOI → catalogue record.

**Institutional circuit (base, no credentials)** — one generic chain applied to every record:
1. record detail → `delivery.almaOpenurl`;
2. resolver page `eu03.alma.exlibrisgroup.com/view/uresolver/...` → services
   `Full text available at: <package>` (the licence package name is kept as `via`), each an
   `operation=resolveService` link;
3. that link 302-chains to the UGA proxy `https://<publisher-with-dashes>.sid2nomade-N.grenet.fr/...`;
   the shard `N` varies between requests, so links are always resolved against the origin of the
   page actually received, never hardcoded;
4. **interstitial rule**: the first hit on a PDF URL may bounce to
   `login.sid2nomade-N.grenet.fr/connect` (EZproxy interstitial, sets `ezproxy*` cookies) → wait,
   then **retry the identical URL**; the PDF then arrives. `get_bytes()` implements this (3 tries);
5. PDF links are read from the proxied landing page; the candidate matching the DOI tail wins
   (a chapter `...-3_2` must never yield the whole book `...-3.pdf`). Publisher links are not always
   `*.pdf`: `/doi/pdf/<doi>` and `/stampPDF/getPDF.jsp?tp=&arnumber=<N>` are recognised too;
6. **last institutional chance**: the same EZproxy serves `https://doi-org.<suffix>/<doi>`, which
   rewrites doi.org to the publisher landing page inside the proxy — needed when a package resolves
   to a journal issue index instead of the article;
7. a record without an entitled package ends with
   `institution: no 'Full text available' service (not entitled)` → the pipeline then tries green
   open access, and reports the record `MISSING` when green OA has no PDF either.

**Coverage rule**: the chain is uniform — every record whose resolver exposes a `Full text
available` service yields a real PDF, whatever the publisher; `via` records which licence package
supplied it, so entitlements stay auditable per reference.

**DOI discovery ladder** (`doi`/`get`): `scholar` → `crossref` (`query.bibliographic`) → `openalex` →
`pubmed` (eutils) → `semanticscholar`. Candidates are ranked by title similarity
(`difflib`, accept ≥ 0.60) and the engine that produced the accepted one is recorded.
Google Scholar answers a JS challenge to plain HTTP clients (no browser session here): the engine
reports the block instead of harvesting false candidates, so the ladder continues on Crossref, the
practical first effective source. Semantic Scholar is rate-limited per IP (429 treated as a
"no hit" round).

**Sole fallback — green open access**: Unpaywall (`best_oa_location.url_for_pdf` then the other
`oa_locations.url_for_pdf`). When Unpaywall has no PDF, the record is `MISSING` and is reported with
its DOI/permalink. The full-text scope of this skill is exactly two sources: the UGA licence through
EZproxy, and green OA through Unpaywall. No other source is queried, suggested or added back.

## BibTeX sidecar (automatic, DOI-validated)

Every downloaded PDF gets `<same basename>.bib` in the target folder (`--no-bib` to skip;
`bib <dir>` rebuilds them from `fetch_report.json`). The generator is reference-agnostic: it depends
only on the record's metadata and on a DOI that the registration agency confirms.

- **Two passes**: Beluga PNX (`pnx.addata`: `au`, `btitle`/`jtitle`, `spage`/`epage`, `pub`, `isbn`,
  `issn`, `genre`) = the site record; **Crossref `/works/<doi>`** = authoritative publisher data and
  wins; Beluga completes the gaps, the search result is the floor.
- **DOI is checked** through the registration agency (`https://doi.org/api/handles/<doi>`,
  `responseCode == 1`), not just assumed.
- **Missing/invalid DOI = a hard stop, not a warning** (`write_bib`):
  1. *convergence retry*: `doi_converge()` rebuilds the query from the record itself
     (title + authors + year + journal, then title alone) through `best_doi()`, and accepts a
     candidate only if its title similarity is ≥ 0.60 **and** the registration agency confirms it.
     Success → the `.bib` is written with the recovered DOI (`doi_convergence` note in
     `fetch_report.json`).
  2. still failing → **no `.bib` at all**; a `<pdf stem>.md` (`# ACTION REQUISE — DOI non vérifié`)
     is written instead, plus a folder-level `NEEDS_DOI.md` listing every blocked reference, plus a
     `!! ...` line on stderr. A stale `.bib` of the same stem is deleted.
  3. closing the loop: `python biblio.py bib "<dir>" --fix-doi "<pdf stem>=10.XXXX/yyyy"` forces the
     DOI, regenerates the `.bib`, deletes the `.md` (and `NEEDS_DOI.md` when the last one is fixed).
- **Crossref quirk**: `container-title` is a LIST and may list the *series* before the book or the
  journal. The list is sorted by similarity against the catalogue container: the winner becomes
  `booktitle`/`journal`, the runner-up becomes `series`.
- Entry type from `type`/`genre`: `journal-article`→`@article`, `book-chapter|bookitem`→`@incollection`,
  `proceedings`→`@inproceedings`, `book`→`@book`, `thesis`→`@phdthesis`, else `@misc`.
  Key = `FamilyYearWord` (`Rumelhart1986Learning`). Authors are `Family, Given and Family, Given`,
  pages are `first--last`.
- **Field layout**: one field per line, `field = {value}` with single spaces (no column alignment).
  The DOI is a bare identifier — `doi = {10.1103/PhysRevLett.121.132701}` — **never** an
  `https://doi.org/...` URL (that affix appears nowhere in the `.bib`); no `url` field is written when
  a DOI exists, the catalogue permalink is only used as `url` for DOI-less records.
- Provenance is written as an `@comment{...}` line (safe for BibTeX): catalogue permalink, Crossref
  endpoint, DOI status, title agreement between catalogue and Crossref.
- **Acceptance check**: the output is standard BibTeX, so any entry can be verified by compiling a
  one-line document (`pdflatex` + `bibtex`, style `plain`). That check is part of the generator, not
  of particular records: no reference is special-cased anywhere in the pipeline.

## Rules

- Institutional first; green open access (Unpaywall) second; when neither serves the record it stays
  `MISSING` and is reported (`fetch_report.json` says
  `institution: no 'Full text available' service (not entitled)`).
- Full-text sources are limited to the two above. Do not query, suggest or re-introduce any
  unlicensed full-text source (mirror, proxy or aggregator), and do not add one to the script.
- Report `MISSING` items with their DOI/permalink instead of inventing content; books/theses
  often have no PDF (hand the permalink to the user).
- `Fetched_auto` = flat dispatch inbox: one PDF per citation, name `YEAR_Lastname_Title.pdf`.
  Topic folders are created later, not by this skill.
- A paywalled paper that nothing licenses is reported as such: give the DOI/permalink and the
  Beluga record so the user can request it through the library. Content is never obtained outside
  the licence or green OA. No credentials are ever stored; personal settings live in the
  git-ignored `config.local.json`.
