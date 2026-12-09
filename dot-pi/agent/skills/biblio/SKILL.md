---
name: biblio
description: Load bibliographic documents (PDF + extracted text + verified BibTeX) for a literature search. Base circuit = Beluga, the UGA library portal (Primo VE) — search the catalogue, resolve each record through the Alma link resolver and the UGA institutional proxy (EZproxy), so subscribed content downloads legally without credentials. DOI discovery queries Crossref then OpenAlex/PubMed/Semantic Scholar (Google Scholar needs a real browser and is reported blocked), and the only fallback is green open access through Unpaywall: a record that neither the licence nor green OA serves is reported as missing. An optional open discovery source, OpenAlex (`search --source openalex`), widens topic/author/source/date search beyond the catalogue and returns metadata and open-access pointers only. No unlicensed full-text source is ever contacted, suggested or added. Use when asked to find, verify, download, cite or read papers/articles for a research topic.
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
$INBOX = "$HOME\Datas\02_RECHERCHE\00_Biblio\Fetched_auto"   # dispatch inbox

python $B doi   "<full citation>"                       # -> DOI + ranked candidates (JSON)
python $B get   "<full citation>" -n 1 -d $INBOX        # DOI -> beluga -> institutional PDF
python $B search "sujet" -n 20 -o "$HOME\Biblio\<sujet>"   # refs.json/.csv/.bib
python $B search "sujet" --source openalex -n 20 -o "<dir>"              # open source (metadata)
python $B search "sujet" --source openalex --year 2020-2026 --oa-only --sort cited_by_count:desc -o "<dir>"
python $B search "sujet" --source openalex --author "Family Given" --filter "type:article" -o "<dir>"
python $B fetch  "$HOME\Biblio\<sujet>"                    # PDFs + .bib + fetch_report.json
python $B bib    "$HOME\Biblio\<sujet>"                    # (re)build the .bib files
python $B bib    "$HOME\Biblio\<sujet>" --fix-doi "STEM=10.XXXX/yyyy"  # unblock a ref
python $B text   "$HOME\Biblio\<sujet>"                    # *.txt (read these)
python $B all   "sujet" -n 10 -d "$HOME\Biblio\<sujet>"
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

## Open source discovery — OpenAlex (`--source openalex`)

`search --source openalex` queries the open catalogue OpenAlex (`https://api.openalex.org`), the
resource that the Inist-CNRS presents in *OpenAlex : une alternative ouverte pour vos recherches
bibliographiques* (`https://www.inist.fr/nos-actualites/openalex-une-alternative-ouverte-pour-vos-recherches-bibliographiques/`).
One work record gives the DOI, the authors, the source, the citation count and the open-access
pointer. OpenAlex gives metadata only, never the full text: the DOI goes to the same two circuits
as always (Beluga licence, then green OA through Unpaywall).

```powershell
python $B search "phase-field fracture" --source openalex -n 20 -o "<dir>"
python $B search "phase field" --source openalex --year 2020-2026 --oa-only -o "<dir>"
python $B search "phase field" --source openalex --author "Emilio Martinez-Paneda" -o "<dir>"
python $B search "phase field" --source openalex --sort cited_by_count:desc -o "<dir>"
python $B search "phase field" --source openalex --filter "primary_location.source.issn:0045-7825" -o "<dir>"
python $B fetch "<dir>"        # the DOI is bridged to its Beluga record, then the licence circuit runs
```

API surface and verified behaviour:

- `GET /works` with `search`, `filter`, `sort`, `per-page` (maximum 200), `page`, `select`, `mailto`.
- No API key for this use. The polite pool comes from `mailto` (`config.local.json` email). The
  anonymous budget is about 1000 requests a day. A free key raises the budget.
- `search=` is a relevance full-text search, and **`sort` cancels it**. With a sort set, OpenAlex
  answers globally sorted works that are off topic. The script therefore sends the query as the
  filter `default.search:"<query>"` when a sort is requested.
- A multi-word `.search` filter must be **quoted**. A quoted filter is an AND/phrase match. An
  unquoted filter is an OR match, and a sort then returns off-topic works.

Filter and author options:

- Filters verified: `doi:`, `title.search:`, `default.search:`, `type:`, `publication_year:`
  (single year or range), `is_oa:`, `is_retracted:`, `primary_location.source.issn:`,
  `authorships.institutions.lineage:`.
- Author search has no name filter: `--author` resolves the name on `/authors` (id and works_count,
  printed as a note), then filters on `authorships.author.id:A...`.

Response shape:

- Fields kept per work: `doi`, `title`, `publication_year`, authorships, `primary_location.source`
  (journal), `open_access` (`is_oa`, `oa_status`, `oa_url`), `cited_by_count`, `type`, and the
  abstract, rebuilt from `abstract_inverted_index`.
- `refs.json` records `source: openalex` and the notes. The ref schema is the Beluga one plus
  `openalex_id`, `cited_by`, `is_oa`, `oa_status`, `oa_url`. `fetch` is source-blind. `oa_url` is
  informational: no download uses it.

**DOI bridge** (`beluga_bridge`): an OpenAlex ref has an empty `recordid`. `fetch` sends its DOI as
a Primo query. It takes the matching catalogue record and fills `context`, `recordid` and
`permalink`. `beluga_doi_match` and the provenance `@comment` record the match.

Test on 5 OpenAlex refs (`phase-field fracture`, 2019-2026). Four refs got a Beluga record and
resolver services. Two downloaded a PDF through Unpaywall. Two stayed MISSING. One book had no
catalogue record.

A second run (`--oa-only`, 2 refs) gave 2 of 2 PDFs, 2 `.bib` and 2 `.txt`. The Elsevier
ScienceDirect landing page yields no PDF link through the proxy. The previous version of the
script fails the same way on the same DOI, so the publisher page is the cause, not the new source.
Elsevier open-access items therefore arrive through Unpaywall.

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
- OpenAlex is a **discovery** source. It supplies metadata and an open-access pointer, and it never
  supplies a PDF. Do not download `oa_url` directly. The OA route stays Unpaywall. The licence
  route stays Beluga/EZproxy.
- Report `MISSING` items with their DOI/permalink instead of inventing content; books/theses
  often have no PDF (hand the permalink to the user).
- `Fetched_auto` = flat dispatch inbox: one PDF per citation, name `YEAR_Lastname_Title.pdf`.
  Topic folders are created later, not by this skill.
- A paywalled paper that nothing licenses is reported as such: give the DOI/permalink and the
  Beluga record so the user can request it through the library. Content is never obtained outside
  the licence or green OA. No credentials are ever stored; personal settings live in the
  git-ignored `config.local.json`.
