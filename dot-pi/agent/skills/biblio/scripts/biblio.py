#!/usr/bin/env python3
"""biblio.py - bibliographic search and full-text acquisition through the UGA library.

Target: Primo VE at beluga.univ-grenoble-alpes.fr (institution 33UGRENOBLE_INST,
vid 33UGRENOBLE_INST:UGrenoble). The public REST API is queried anonymously; entitled full
text is obtained through the Alma link resolver and the institutional EZproxy, so no personal
login is required whatever the reference.

Subcommands
  doi    "citation"                       -> DOI + ranked candidates (JSON)
  get    "citation" -n K -d DEST          -> DOI -> catalogue record -> institutional PDF
  search "query" [-n 20] [-o DIR]         -> DIR/refs.json + refs.csv + refs.bib
         --source openalex [--year 2020-2026] [--oa-only] [--filter K:V,...]
         [--author "Name"] [--sort cited_by_count:desc] [--page 2]
  fetch  DIR|refs.json [-d DEST]          -> PDFs + one .bib per PDF + fetch_report.json
  bib    DIR [--fix-doi STEM=DOI]         -> (re)build the .bib sidecars
  text   DEST                             -> DEST/*.txt (pdftotext)
  all    "query" [-n 10] [-d DEST]         -> search + fetch + text

Full-text ladder per record: Alma resolver (institutional) -> Unpaywall (green OA) -> reported
as missing. Only these two sources are queried: a record that neither of them serves becomes
MISSING, and no other full-text source is ever contacted or suggested. Every delivered PDF gets
a BibTeX sidecar whose DOI is validated
at registration time; a record whose DOI cannot be established gets no .bib at all.

Discovery sources (metadata only, never full text): Beluga/Primo VE (default, the catalogue),
OpenAlex (https://openalex.org, `--source openalex`: works by title/abstract search, DOI,
author, institution, source, year, OA status), then the DOI ladder
crossref/openalex/pubmed/semanticscholar. Whatever the discovery source, a ref without a
catalogue recordid is bridged to Beluga through its DOI before any download is attempted.
"""
import argparse, csv, difflib, json, os, re, shutil, subprocess, sys, time, unicodedata
import urllib.parse as up

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

try:
    import requests
except ImportError:
    sys.exit("ERROR: python module 'requests' missing -> pip install requests")

HOST = "https://beluga.univ-grenoble-alpes.fr"
VID = "33UGRENOBLE_INST:UGrenoble"
INST = "33UGRENOBLE_INST"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")

S = requests.Session()
S.headers.update({"User-Agent": UA, "Accept-Language": "fr,en;q=0.8"})

CFG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "config.json")
CFG_LOCAL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "config.local.json")


def load_cfg():
    """config.json (shareable defaults) then config.local.json (git-ignored: email, keys)."""
    cfg = {}
    for p in (CFG_PATH, CFG_LOCAL):
        try:
            with open(p, encoding="utf-8") as f:
                cfg.update(json.load(f))
        except Exception:
            pass
    return cfg


CFG = load_cfg()


def mail_params():
    """Polite-pool contact (Crossref/OpenAlex). Empty dict if no local email configured."""
    e = (CFG.get("email") or "").strip()
    return {"mailto": e} if e else {}


def die(msg):
    print(f"ERROR: {msg}", file=sys.stderr)
    sys.exit(1)


def slug(s, n=60):
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode()
    s = re.sub(r"[^\w\- ]+", "", s, flags=re.U)
    s = re.sub(r"\s+", "_", s.strip())[:n].strip("_")
    return s or "untitled"


def lastname(authors):
    first = (authors or "").split(";")[0].split(",")[0].strip()
    return slug(first, 20) or "anon"


# ----------------------------------------------------------------- DOI discovery
# Engines are queried in order and each failure mode is detected, never assumed:
#   * scholar answers a JS challenge instead of results for plain HTTP clients, so the
#     function reports the block rather than harvesting false DOI candidates;
#   * crossref / openalex / pubmed answer JSON queries; semanticscholar is rate-limited per
#     IP and may answer 429, which is treated as 'no hit' for that round;
#   * a raw DOI is itself a valid Primo query, which bridges DOI -> catalogue record.
DOI_RE = re.compile(r"10\.\d{4,9}/[-._;()/:A-Za-z0-9]+")
GS_URL = "https://scholar.google.com/scholar"


def _norm_txt(s):
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9 ]+", " ", s).strip()


def _sim(a, b):
    return difflib.SequenceMatcher(None, _norm_txt(a), _norm_txt(b)).ratio()


def _clean_doi(d):
    return d.rstrip(".,;)]}").lower()


def scholar_dois(query):
    """Google Scholar first pass: DOI candidates found on the result page."""
    try:
        r = S.get(GS_URL, params={"q": query, "hl": "en"}, timeout=40)
    except Exception as e:
        return [], f"error {type(e).__name__}"
    if "sgsync" in r.url or "Verifying..." in r.text or "unusual traffic" in r.text.lower():
        return [], "blocked: google sgsync JS challenge (needs a real browser)"
    dois = list(dict.fromkeys(_clean_doi(d) for d in DOI_RE.findall(r.text)))
    return dois, ("" if dois else "no doi on scholar page")


def crossref_hits(query, rows=5):
    try:
        r = S.get("https://api.crossref.org/works", timeout=40, params={
            "query.bibliographic": query, "rows": str(rows), **mail_params(),
            "select": "DOI,title,issued,container-title,author,type"})
        items = r.json()["message"]["items"]
    except Exception:
        return []
    out = []
    for it in items:
        out.append({"doi": _clean_doi(it.get("DOI", "")),
                    "title": (it.get("title") or [""])[0],
                    "year": str((it.get("issued", {}).get("date-parts") or [[""]])[0][0]),
                    "source": "crossref"})
    return out


def openalex_hits(query, rows=5):
    try:
        r = S.get("https://api.openalex.org/works", timeout=40, params={
            "search": query, "per-page": str(rows), **mail_params()})
        items = r.json().get("results", [])
    except Exception:
        return []
    return [{"doi": _clean_doi((it.get("doi") or "").replace("https://doi.org/", "")),
             "title": it.get("title") or "", "year": str(it.get("publication_year") or ""),
             "source": "openalex"} for it in items if it.get("doi")]


def pubmed_hits(query, rows=5):
    try:
        j = S.get("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi", timeout=40,
                  params={"db": "pubmed", "term": query, "retmode": "json", "retmax": str(rows)}).json()
        ids = j["esearchresult"]["idlist"]
        if not ids:
            return []
        s = S.get("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi", timeout=40,
                  params={"db": "pubmed", "id": ",".join(ids), "retmode": "json"}).json()["result"]
    except Exception:
        return []
    out = []
    for pid in ids:
        it = s.get(pid, {})
        doi = next((x["value"] for x in it.get("articleids", []) if x.get("idtype") == "doi"), "")
        if doi:
            out.append({"doi": _clean_doi(doi), "title": it.get("title", "").rstrip("."),
                        "year": (it.get("pubdate", "") or "")[:4], "source": "pubmed"})
    return out


def semanticscholar_hits(query, rows=5):
    try:
        r = S.get("https://api.semanticscholar.org/graph/v1/paper/search", timeout=40,
                  params={"query": query, "limit": str(rows), "fields": "title,year,externalIds"})
        if r.status_code != 200:
            return []
        items = r.json().get("data", [])
    except Exception:
        return []
    return [{"doi": _clean_doi(it["externalIds"]["DOI"]), "title": it.get("title", ""),
             "year": str(it.get("year") or ""), "source": "semanticscholar"}
            for it in items if (it.get("externalIds") or {}).get("DOI")]


ENGINES = {"scholar": None, "crossref": crossref_hits, "openalex": openalex_hits,
           "pubmed": pubmed_hits, "semanticscholar": semanticscholar_hits}
DEFAULT_ORDER = ["scholar", "crossref", "openalex", "pubmed", "semanticscholar"]


def best_doi(query, order=None, min_score=0.60):
    """Rank DOI candidates from every engine against `query` (title similarity).
    Returns (best_hit_or_None, ranked_list, notes)."""
    order = order or CFG.get("doi_engines") or DEFAULT_ORDER
    notes, cands = [], []
    for eng in order:
        fn = ENGINES.get(eng)
        if eng == "scholar":
            dois, note = scholar_dois(query)
            if note:
                notes.append(f"scholar: {note}")
            if dois:  # verify scholar candidates through crossref metadata
                for d in dois[:3]:
                    for h in crossref_hits(d, rows=1):
                        if h["doi"] == d:
                            cands.append(h)
            continue
        if fn is None:
            continue
        hits = fn(query)
        if not hits:
            notes.append(f"{eng}: no hit")
        cands.extend(hits)
    for c in cands:
        c["score"] = round(_sim(query, c.get("title", "")), 3)
    cands.sort(key=lambda c: -c["score"])
    best = next((c for c in cands if c["score"] >= min_score), None)
    if not best and cands:
        notes.append(f"best score {cands[0]['score']} < {min_score}")
    return best, cands, notes


def cmd_doi(a):
    order = [a.engine] if a.engine else None
    best, cands, notes = best_doi(a.query, order)
    for n in notes:
        print(f"  note: {n}")
    print(json.dumps({"doi": (best or {}).get("doi"), "best": best,
                      "candidates": cands[:8]}, ensure_ascii=False, indent=1))
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump({"query": a.query, "best": best, "candidates": cands, "notes": notes},
                      f, ensure_ascii=False, indent=1)
    if not best:
        sys.exit(1)


# ----------------------------------------------------------------- Beluga search
def beluga_search(query, limit=20, offset=0, scope="MyInst_and_CI", tab="Everything",
                  sort="rank", extra=""):
    params = {
        "blendFacetsSeparately": "false", "disableCache": "false", "getMore": "0",
        "inst": INST, "lang": "fr", "limit": str(limit), "mode": "Basic", "offset": str(offset),
        "newspapersActive": "false", "newspapersSearch": "false", "pcAvailability": "false",
        "q": "any,contains," + query, "qExclude": "", "qInclude": "", "rapido": "false",
        "refEntryActive": "false", "rtaLinks": "true", "scope": scope,
        "searchInFulltextUserSelection": "false", "skipDelivery": "Y", "sort": sort,
        "tab": tab, "vid": VID,
    }
    url = f"{HOST}/primaws/rest/pub/pnxs?" + up.urlencode(params) + extra
    r = S.get(url, timeout=60)
    if r.status_code != 200:
        die(f"Beluga search HTTP {r.status_code} on {url}")
    return r.json()


def normalize(doc):
    p = doc.get("pnx", {})
    disp, add, ctrl = p.get("display", {}), p.get("addata", {}), p.get("control", {})
    first = lambda k, d={}: (d.get(k)[0] if isinstance(d.get(k), list) and d.get(k) else d.get(k))
    raw_date = first("date", disp) or add.get("date", "") or ""
    years = re.findall(r"\b(1[89]\d\d|20\d\d)\b", str(raw_date))
    return {
        "recordid": first("recordid", ctrl),
        "context": doc.get("context"),
        "title": first("title", disp) or first("atitle", add),
        "authors": "; ".join(disp.get("creator", []) or []),
        "year": years[0] if years else "",
        "journal": first("jtitle", add) or first("ispartof", disp),
        "doi": (first("doi", add) or "").lower().replace("https://doi.org/", ""),
        "type": first("type", disp),
        "publisher": first("pub", add),
        "source_url": doc.get("@id", ""),
        "permalink": f"{HOST}/nde/search?vid={VID}&docid={first('recordid', ctrl)}",
    }


def write_refs(out, query, docs, total, source="beluga", notes=()):
    """refs.json / refs.csv / refs.bib for any source — one schema, so `fetch` is source-blind."""
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "refs.json"), "w", encoding="utf-8") as f:
        json.dump({"query": query, "source": source, "total": total, "notes": list(notes),
                   "refs": docs}, f, ensure_ascii=False, indent=1)
    cols = [k for k in REF_COLS if any(k in d for d in docs)] or ["title"]
    with open(os.path.join(out, "refs.csv"), "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        w.writeheader()
        w.writerows(docs)
    with open(os.path.join(out, "refs.bib"), "w", encoding="utf-8") as f:
        for i, d in enumerate(docs, 1):
            key = f"{lastname(d.get('authors'))}{d.get('year') or 'nd'}{i}"
            f.write(f"@article{{{slug(key, 40)},\n  title = {{{d.get('title', '')}}},\n"
                    f"  author = {{{d.get('authors', '')}}},\n  year = {{{d.get('year', '')}}},\n"
                    f"  journal = {{{d.get('journal') or ''}}},\n  doi = {{{d.get('doi', '')}}},\n"
                    f"  url = {{{d.get('permalink', '')}}}\n}}\n\n")
    print(f"{len(docs)} refs / {total} hits -> {out}/refs.json  (source: {source})")
    for d in docs:
        print(f"  [{d.get('year') or '----'}] {str(d.get('title'))[:70]} | doi={d.get('doi') or '-'}")
    return out


def cmd_search(a):
    out = a.out or "."
    if getattr(a, "source", "beluga") == "openalex":
        docs, total, notes = openalex_search(
            a.query, a.n, filters=getattr(a, "filter", "") or "",
            year=getattr(a, "year", "") or "", oa_only=getattr(a, "oa_only", False),
            sort=getattr(a, "sort", "") or "relevance_score:desc",
            author=getattr(a, "author", "") or "", page=getattr(a, "page", 1) or 1)
        return write_refs(out, a.query, docs, total, "openalex", notes)
    ignored = [k for k in ("filter", "year", "oa_only", "author", "page") if getattr(a, k, None)]
    if ignored:
        print("  note: beluga ignores " + ", ".join("--" + k.replace('_', '-') for k in ignored)
              + " (use --source openalex)")
    data = beluga_search(a.query, a.n)
    docs = [normalize(d) for d in data.get("docs", [])]
    return write_refs(out, a.query, docs, data.get("info", {}).get("total"), "beluga")


# ------------------------------------------------- open bibliographic source: OpenAlex
# OpenAlex (https://openalex.org, Inist-CNRS webinars "OpenAlex: une alternative ouverte")
# is queried as a METADATA + open-access-pointer source, never as a full-text source: it
# widens topic/author/institution discovery beyond the local catalogue, then the DOI is
# handed to the same two full-text circuits (Beluga licence, then green OA/Unpaywall).
OA_API = "https://api.openalex.org"
REF_COLS = ["recordid", "context", "title", "authors", "year", "journal", "doi", "type",
            "publisher", "openalex_id", "cited_by", "is_oa", "oa_status",
            "permalink", "source_url"]
OA_SELECT = ("id,doi,title,publication_year,publication_date,authorships,primary_location,"
             "open_access,cited_by_count,type,language,abstract_inverted_index")
OA_MAX_PER_PAGE = 200


def oa_author_ids(name, rows=5):
    """OpenAlex has no author-name filter: resolve the name on /authors, then filter by id."""
    try:
        r = S.get(f"{OA_API}/authors", timeout=40, params={
            "search": name, "per-page": str(rows), "select": "id,display_name,works_count",
            **mail_params()})
        items = r.json().get("results", []) if r.status_code == 200 else []
    except Exception:
        items = []
    return [(it.get("id") or "").rsplit("/", 1)[-1] for it in items if it.get("id")], \
        [(it.get("display_name"), it.get("works_count")) for it in items]


def oa_abstract(inv):
    """OpenAlex ships abstracts as an inverted index -> plain text."""
    if not inv:
        return ""
    pos = {i: w for w, idxs in inv.items() for i in idxs}
    return " ".join(pos[i] for i in sorted(pos))


def oa_normalize(w):
    """OpenAlex work -> the Beluga ref schema (recordid/context empty: the DOI is the bridge)."""
    oa = w.get("open_access") or {}
    src = ((w.get("primary_location") or {}).get("source") or {})
    names = [((a.get("author") or {}).get("display_name") or "") for a in (w.get("authorships") or [])]
    doi = (w.get("doi") or "").replace("https://doi.org/", "").lower()
    wid = (w.get("id") or "").rsplit("/", 1)[-1]
    return {
        "recordid": "", "context": "",
        "title": re.sub(r"\s+", " ", w.get("title") or "").strip(),
        "authors": "; ".join(n for n in names if n),
        "year": str(w.get("publication_year") or ""),
        "journal": src.get("display_name") or "",
        "doi": doi, "type": w.get("type") or "",
        "publisher": src.get("host_organization_name") or "",
        "source_url": w.get("id") or "",
        "permalink": f"https://openalex.org/{wid}" if wid else "",
        "openalex_id": wid, "cited_by": w.get("cited_by_count"),
        "is_oa": bool(oa.get("is_oa")), "oa_status": oa.get("oa_status") or "",
        "oa_url": oa.get("oa_url") or "", "abstract": oa_abstract(w.get("abstract_inverted_index")),
        "source": "openalex",
    }


def openalex_search(query, limit=20, filters="", year="", oa_only=False,
                    sort="relevance_score:desc", author="", page=1):
    """Topic search on api.openalex.org -> (refs, total, notes). No key needed: the polite
    pool is set by mailto, and the anonymous budget is roughly 1000 requests per day.

    OpenAlex quirk (verified): `search=` is a relevance full-text search and it is SILENTLY
    ignored as soon as `sort` is set (the results become globally sorted, off-topic). A sorted
    query must therefore travel as a filter, and a multi-word filter query must be QUOTED:
    `default.search:\"phase-field fracture\"` is an AND/phrase match (4121 hits, on topic),
    while the unquoted form is an OR match (18523 hits, off topic once sorted).
    """
    notes = []
    fl = [f.strip() for f in (filters or "").split(",") if f.strip()]
    if year:
        fl.append("publication_year:" + str(year))
    if oa_only:
        fl.append("is_oa:true")
    if author:
        ids, seen = oa_author_ids(author)
        if ids:
            fl.append("authorships.author.id:" + "|".join(ids))
            notes.append(f"author '{author}' -> " + ", ".join(f"{n} ({c} works)" for n, c in seen))
        else:
            notes.append(f"author '{author}': no OpenAlex author id, filter dropped")
    params = {"per-page": str(min(max(int(limit), 1), OA_MAX_PER_PAGE)),
              "page": str(max(int(page), 1)), "select": OA_SELECT, **mail_params()}
    sortable = bool(sort) and not str(sort).startswith("relevance")
    if query and sortable:
        fl.append('default.search:"%s"' % re.sub(r'"', " ", query).strip())
        notes.append(f"sort={sort}: query sent as filter default.search:\"{query}\" "
                     "(OpenAlex ignores search= when a sort is set)")
    elif query:
        params["search"] = query
    if fl:
        params["filter"] = ",".join(fl)
    if sort:
        params["sort"] = sort
    r = S.get(f"{OA_API}/works", params=params, timeout=60)
    if r.status_code != 200:
        die(f"OpenAlex HTTP {r.status_code}: {r.text[:300]}")
    j = r.json()
    return [oa_normalize(it) for it in j.get("results", [])], \
        (j.get("meta") or {}).get("count"), notes


# ----------------------------------------------------------------- full text
# ---- 1) BASE CIRCUIT: Beluga -> Alma resolver -> UGA proxy (EZproxy) -> PDF. No credentials.
ALMA = "https://eu03.alma.exlibrisgroup.com"
SERVICE_RE = re.compile(r'<span class="internalTitle">\s*([^<]*)</span>\s*<a[^>]*href="([^"]+)"[^>]*>\s*([^<]*)</a>', re.S)


def beluga_detail(context, recordid):
    url = f"{HOST}/primaws/rest/pub/pnxs/{context}/{recordid}"
    try:
        r = S.get(url, params={"vid": VID, "inst": INST, "lang": "fr"}, timeout=60)
        return r.json() if r.status_code == 200 else None
    except Exception:
        return None


def resolver_services(openurl):
    """[(label, url)] for every 'Full text available at: <label>' service of the Alma resolver."""
    out = []
    if not openurl:
        return out
    try:
        r = S.get(openurl.replace(" ", "%20"), timeout=60)
    except Exception:
        return out
    for label, href, pkg in SERVICE_RE.findall(r.text):
        if "full text" not in label.lower():          # skip 'No full text' / print / ILL blocks
            continue
        href = href.replace("&amp;", "&")
        name = re.sub(r"\s+", " ", (label + " " + pkg)).strip(" :")
        out.append((name, href if href.startswith("http") else ALMA + href))
    return out


def _pdf_candidates(html, base_url):
    roots = ["https://" + base_url.split("//", 1)[-1].split("/")[0], base_url.rstrip("/")]
    out = []
    for m in re.finditer(r'(?:href|content|src)=["\']([^"\']+)["\']', html, re.I):
        u = m.group(1).strip()
        low = u.lower()
        # publisher PDF links are not always '*.pdf' (Wiley: /doi/pdf/<doi>, IEEE: stampPDF)
        if ".pdf" not in low and not any(k in low for k in ("/pdf/", "pdfdirect", "epdf", "stamppdf")):
            continue
        if low.endswith((".css", ".js", ".png", ".jpg")):
            continue
        if u.startswith("//"):
            u = "https:" + u
        elif u.startswith("/"):
            u = roots[0] + u
        elif not u.startswith("http"):
            u = base_url.rstrip("/") + "/" + u
        out.append(u.replace("&amp;", "&"))
    return list(dict.fromkeys(out))


PROXY_RE = re.compile(r"sid2nomade-\d+\.grenet\.fr")


def _pdf_from_page(url, doi_id=""):
    """Landing page -> PDF bytes. Handles IEEE (arnumber -> stampPDF) and DOI-preference."""
    try:
        r = S.get(url, timeout=120, allow_redirects=True)
    except Exception as e:
        return None, f"{type(e).__name__}"
    if r.content[:4] == b"%PDF":
        return r.content, None
    cands = _pdf_candidates(r.text, r.url)
    m = (re.search(r"/document/(\d{6,10})", r.url)
         or re.search(r'arnumber[=:]\s*"?(\d{6,10})', r.text))
    if m:
        root = re.match(r"https?://[^/]+", r.url).group(0)
        cands.insert(0, f"{root}/stampPDF/getPDF.jsp?tp=&arnumber={m.group(1)}&ref=")
    cands.sort(key=lambda u: (doi_id and doi_id in u.lower(), -len(u)), reverse=True)
    errs = []
    for cu in cands[:5]:
        c, e = get_bytes(cu, referer=r.url)
        if c:
            return c, None
        errs.append(f"{str(e)[:60]} -> {cu[:80]}")
    return None, ("; ".join(errs)[:300] or "no pdf link on landing page")


def get_bytes(url, referer=None, tries=3):
    """GET a URL; survives the EZproxy interstitial (login.sid2nomade-*.grenet.fr/connect
    sets ezproxy cookies -> the SAME url must be retried). Returns (bytes|None, error)."""
    hdrs = {"Referer": referer} if referer else {}
    last = None
    for _ in range(tries):
        try:
            r = S.get(url, timeout=120, headers=hdrs, allow_redirects=True)
        except Exception as e:
            return None, f"{type(e).__name__}: {str(e)[:70]}"
        if r.content[:4] == b"%PDF":
            return r.content, None
        last = f"HTTP {r.status_code} ctype={(r.headers.get('content-type') or '')[:30]}"
        if "grenet.fr" in r.url and "/connect" in r.url:
            time.sleep(1.5)
            continue
        break
    return None, last


def beluga_bridge(ref):
    """Give a ref from another source (OpenAlex, a bibliography) its catalogue identity:
    a raw DOI is a valid Primo query, so it lands on the very record the licence serves.
    Returns the same ref with context/recordid/permalink filled when a record is found."""
    if (ref.get("context") and ref.get("recordid")) or not (ref.get("doi") or "").strip():
        return ref
    hits = refs_from_doi(ref["doi"].strip(), 1)
    if hits and hits[0].get("recordid"):
        out = dict(ref)
        out.update(context=hits[0].get("context"), recordid=hits[0].get("recordid"),
                   permalink=hits[0].get("permalink") or ref.get("permalink"),
                   beluga_doi_match=(hits[0].get("doi") or ""))
        return out
    return ref


def institutional_pdf(ref):
    """Resolve a Beluga record to a PDF through the UGA institutional proxy."""
    ctx, rid = ref.get("context"), ref.get("recordid")
    if not (ctx and rid):
        return None, None, "no beluga recordid"
    det = beluga_detail(ctx, rid)
    if not det:
        return None, None, "beluga detail failed"
    services = resolver_services((det.get("delivery") or {}).get("almaOpenurl"))
    if not services:
        return None, None, "no 'Full text available' service (not entitled)"
    doi_id = (ref.get("doi") or ref.get("recordid") or "").split("/")[-1].lower()
    errs, suffix = [], None
    for label, svc in services:
        try:
            r = S.get(svc, timeout=120, allow_redirects=True)
        except Exception as e:
            errs.append(f"{label}: {type(e).__name__}")
            continue
        mx = PROXY_RE.search(r.url)
        suffix = mx.group(0) if mx else suffix
        if r.content[:4] == b"%PDF":
            return r.content, label, None
        c, e = _pdf_from_page(r.url, doi_id)     # follow the proxied landing page
        if c:
            return c, label, None
        errs.append(f"{label}: {e}")
    # last institutional chance: the same EZproxy accepts https://doi-org.<suffix>/<doi>
    doi = ref.get("doi")
    if suffix and doi:
        c, e = _pdf_from_page(f"https://doi-org.{suffix}/{doi}", doi_id)
        if c:
            return c, f"beluga proxy doi-org ({suffix})", None
        errs.append(f"doi-org fallback: {e}")
    return None, None, "; ".join(errs)[:400] or "services without pdf link"


# ---- 2) open access ----
def unpaywall_pdf(doi):
    email = CFG.get("email") or "anonymous@example.org"
    try:
        j = S.get(f"https://api.unpaywall.org/v2/{up.quote(doi)}?email={up.quote(email)}",
                  timeout=30).json()
    except Exception:
        return None
    cands = [l.get("url_for_pdf") for l in j.get("oa_locations", []) if l.get("url_for_pdf")]
    best = (j.get("best_oa_location") or {}).get("url_for_pdf")
    for u in ([best] if best else []) + cands:
        if u:
            return u
    return None


def download(url, dest):
    try:
        r = S.get(url, timeout=90, allow_redirects=True)
    except Exception as e:
        return None, f"{type(e).__name__}: {e}"
    if r.status_code != 200 or not r.content.startswith(b"%PDF"):
        return None, f"HTTP {r.status_code} ctype={r.headers.get('content-type')}"
    with open(dest, "wb") as f:
        f.write(r.content)
    return dest, None


def cmd_fetch(a):
    src = a.src
    refs_file = src if src.endswith(".json") else os.path.join(src, "refs.json")
    dest = a.dest or src
    os.makedirs(dest, exist_ok=True)
    with open(refs_file, encoding="utf-8") as f:
        refs = json.load(f)["refs"]
    use_inst = CFG.get("institution", True) and not a.no_institution
    report, ok = [], 0
    for i, r in enumerate(refs, 1):
        r = beluga_bridge(r)          # OpenAlex/DOI refs get their catalogue recordid here
        doi = r.get("doi", "")
        name = f"{r.get('year') or 'nd'}_{lastname(r.get('authors'))}_{slug(r['title'], 50)}"
        pdf = os.path.join(dest, name + ".pdf")
        entry = dict(r, pdf=None, via=None, error=None)
        if os.path.exists(pdf) and os.path.getsize(pdf) > 20000:
            entry.update(pdf=pdf, via="cached")
        else:
            if use_inst:
                content, label, err = institutional_pdf(r)
                if content:
                    open(pdf, "wb").write(content)
                    entry.update(pdf=pdf, via=f"beluga:{label}")
                else:
                    entry["error"] = f"institution: {err}"
            if not entry["pdf"] and doi:
                u = unpaywall_pdf(doi)
                if u:
                    p, err = download(u, pdf)
                    if p:
                        entry.update(pdf=p, via="unpaywall")
                    else:
                        entry["error"] = (entry["error"] or "") + f" | unpaywall: {err}"
        ok += bool(entry["pdf"])
        if entry["pdf"] and not getattr(a, "no_bib", False):
            write_bib(dest, entry)
        report.append(entry)
        print(f"{i}/{len(refs)} {str(entry['via'] or 'MISSING'):34s} "
              f"{os.path.basename(entry['pdf'] or '-')}"
              + (f"\n        !! {entry['error']}" if entry["error"] and not entry["pdf"] else ""))
    with open(os.path.join(dest, "fetch_report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=1)
    alarm = write_needs_doi(dest, report)
    print(f"\n{ok}/{len(report)} PDFs in {dest}  (report: fetch_report.json)")
    if alarm:
        print(f"!! {sum(1 for e in report if e.get('needs_doi'))} reference(s) WITHOUT verified DOI"
              f" -> no .bib, see {os.path.basename(alarm)}", file=sys.stderr)
    return dest


def refs_from_doi(doi, limit=3):
    """DOI -> Beluga ref(s). A raw DOI is accepted as a Primo query string."""
    d = beluga_search(doi, limit)
    refs = [normalize(x) for x in d.get("docs", [])]
    exact = [r for r in refs if r.get("doi") == doi.lower()]
    return exact or refs[:1]


def cmd_get(a):
    """get <citation> -d DEST : DOI discovery (scholar->crossref->openalex->pubmed) then
    Beluga institutional fetch into DEST (the dispatch inbox)."""
    import tempfile
    os.makedirs(a.dest, exist_ok=True)
    refs = []
    if not a.no_doi_lookup:
        best, cands, notes = best_doi(a.query)
        for n in notes:
            print(f"  note: {n}")
        if best:
            print(f"  DOI via {best['source']}: {best['doi']}  (score {best['score']}) "
                  f"- {best['title'][:60]}")
            refs = refs_from_doi(best["doi"], max(1, a.n))
    if not refs:
        print("  fallback: plain Beluga title search")
        d = beluga_search(a.query, a.n)
        refs = [normalize(x) for x in d.get("docs", [])]
    with tempfile.TemporaryDirectory() as td:
        with open(os.path.join(td, "refs.json"), "w", encoding="utf-8") as f:
            json.dump({"query": a.query, "refs": refs}, f, ensure_ascii=False, indent=1)
        cmd_fetch(argparse.Namespace(src=td, dest=a.dest,
                                     no_institution=getattr(a, "no_institution", False),
                                     no_bib=getattr(a, "no_bib", False)))


# ----------------------------------------------------------------- text
def find_pdftotext():
    for c in (shutil.which("pdftotext"), r"C:\Program Files\MiKTeX\miktex\bin\x64\pdftotext.exe"):
        if c and os.path.exists(c):
            return c
    return None


# ----------------------------------------------------------------- BibTeX (.bib beside each PDF)
DOI_HANDLE = "https://doi.org/api/handles/"


def doi_registered(doi):
    """True if the DOI exists at its registration agency (Crossref/DataCite/...)."""
    try:
        r = S.get(DOI_HANDLE + up.quote(doi, safe="/;:()._-"), params={"type": "URL"}, timeout=30)
        return r.status_code == 200 and (r.json() or {}).get("responseCode") == 1
    except Exception:
        return False


def crossref_meta(doi):
    try:
        r = S.get(f"https://api.crossref.org/works/{up.quote(doi, safe='/;:()._-')}", timeout=40,
                  params=mail_params())
        return r.json()["message"] if r.status_code == 200 else None
    except Exception:
        return None


def _one(v):
    return (v[0] if isinstance(v, list) and v else v) or ""


def beluga_meta(ref):
    """Metadata as shown by Beluga itself (pnx.addata + pnx.display) — the 'site' pass."""
    if not (ref.get("context") and ref.get("recordid")):
        return {}
    det = beluga_detail(ref["context"], ref["recordid"])
    if not det:
        return {}
    p = det.get("pnx", {})
    add, disp = p.get("addata", {}), p.get("display", {})
    au = add.get("au") or disp.get("creator") or []
    return {
        "title": _one(add.get("title")) or _one(add.get("atitle")) or _one(disp.get("title")),
        "container": _one(add.get("jtitle")) or _one(add.get("btitle")) or "",
        "authors": [a if isinstance(a, str) else "; ".join(a) for a in au],
        "year": (_one(add.get("date")) or "")[:4],
        "volume": _one(add.get("volume")), "issue": _one(add.get("issue")),
        "spage": _one(add.get("spage")), "epage": _one(add.get("epage")),
        "publisher": _one(add.get("pub")) or _one(disp.get("publisher")),
        "isbn": _one(add.get("isbn")), "issn": _one(add.get("issn")),
        "genre": _one(add.get("genre")) or _one(disp.get("type")),
        "doi": _one(add.get("doi")),
    }


def _bib_escape(s):
    s = (s or "").replace("&", r"\&").replace("%", r"\%").replace("#", r"\#")
    return re.sub(r"\s+", " ", s).strip()


def _bib_key(family, year, title):
    w = next((x for x in re.findall(r"[A-Za-z]{4,}", title or "") if x.lower() not in
              ("with", "from", "case", "study", "using", "based", "large", "their", "these", "study")), "Ref")
    return slug(f"{family}{year or 'nd'}{w}", 40)


def build_bibtex(ref):
    """BibTeX for one record: catalogue metadata + Crossref (authoritative), DOI validated.
    The output is independent of the record's origin: any reference with a registered DOI
    yields a compilable entry. Returns (text, warnings, citation_key)."""
    doi = (ref.get("doi") or "").strip().lower()
    warns = {}
    cr = crossref_meta(doi) if doi else None
    bm = beluga_meta(ref)
    registered = doi_registered(doi) if doi else False
    if not doi:
        warns["doi"] = "no DOI in the record"
    elif not registered:
        warns["doi"] = f"DOI {doi} NOT registered at doi.org"

    # ---------------- merge: Crossref wins, Beluga completes, search ref is the floor
    ct = (cr or {})
    title = _one(ct.get("title")) or bm.get("title") or ref.get("title", "")
    raw_ct = [c for c in (ct.get("container-title") or []) if c]
    container, series = "", ""
    if raw_ct:
        want = bm.get("container") or ""
        raw_ct.sort(key=lambda c: _sim(c, want), reverse=True)   # Crossref often lists series FIRST
        container = raw_ct[0]
        rest = [c for c in raw_ct[1:] if _sim(c, container) < 0.9]
        series = rest[0] if rest else ""
    if not container:
        container = bm.get("container") or ""
    authors = []
    for a in ct.get("author") or []:
        if a.get("family"):
            authors.append(f"{a['family']}, {a.get('given', '')}".strip().rstrip(","))
        elif a.get("name"):
            authors.append(a["name"])
    if not authors:
        authors = [a for a in bm.get("authors", []) if a] or [x.strip() for x in (ref.get("authors") or "").split(";") if x.strip()]
    year = str((ct.get("issued", {}).get("date-parts") or [[""]])[0][0] or "") or bm.get("year") or ref.get("year", "")
    pages = (ct.get("page") or "").replace("-", "--")
    if not pages and (bm.get("spage") or bm.get("epage")):
        pages = f"{bm.get('spage', '')}--{bm.get('epage', '')}".strip("-")
    volume = str(ct.get("volume") or bm.get("volume") or "")
    issue = str(ct.get("issue") or bm.get("issue") or "")
    publisher = ct.get("publisher") or bm.get("publisher") or ref.get("publisher", "")
    genre = (ct.get("type") or bm.get("genre") or ref.get("type") or "").lower()

    kind = "article"
    if any(k in genre for k in ("chapter", "bookitem", "book-chapter")):
        kind = "incollection"
    elif any(k in genre for k in ("proceeding", "conference")):
        kind = "inproceedings"
    elif any(k in genre for k in ("book", "monograph")):
        kind = "book"
    elif any(k in genre for k in ("thesis", "dissertation")):
        kind = "phdthesis"
    elif any(k in genre for k in ("report", "preprint", "posted-content", "other", "dataset")):
        kind = "misc"
    elif not genre:                                  # nothing usable -> safest generic entry
        kind = "misc"

    family = (authors[0].split(",")[0] if authors else "anon").strip()
    key = _bib_key(slug(family, 30), year, title)
    fields = [(f, v) for f, v in [
        ("author", " and ".join(authors)), ("title", title),
        ("journal" if kind == "article" else "booktitle", container),
        ("series", series if kind in ("incollection", "inproceedings", "book") else ""),
        ("year", year), ("volume", volume), ("number", issue), ("pages", pages),
        ("publisher", publisher), ("doi", doi),
        ("isbn", _one(ct.get("ISBN")) or bm.get("isbn", "") if kind in ("book", "incollection") else ""),
        ("issn", _one(ct.get("ISSN")) or bm.get("issn", "") if kind == "article" else ""),
        ("url", "" if doi else (ref.get("permalink") or "")),   # DOI carries the link; no https://doi.org/ affix
    ] if v]
    body = ",\n".join(f"  {f} = {{{_bib_escape(v) if f not in ('doi', 'url', 'issn', 'isbn', 'pages', 'year', 'volume', 'number') else v}}}"
                      for f, v in fields)
    prov = []
    prov.append(f"source: {ref.get('source') or 'beluga'} {ref.get('permalink', '')}")
    if ref.get("openalex_id"):
        prov.append("discovery: openalex " + ref["openalex_id"])
    if ref.get("beluga_doi_match"):
        prov.append(f"catalogue doi match: {ref['beluga_doi_match']}")
    if cr:
        prov.append("metadata: crossref /works/" + doi)
    prov.append(f"doi: {'registered (doi.org handle responseCode 1)' if registered else (warns.get('doi') or 'none')}")
    if ct and bm.get("title"):
        prov.append(f"title agreement crossref/beluga: {_sim(_one(ct.get('title')), bm['title']):.3f}")
    prov.append("generated by pi skill biblio on " + time.strftime("%Y-%m-%d"))
    text = ("@comment{biblio provenance | " + " | ".join(prov) + "}\n"
            + ("% WARNING: " + warns["doi"] + "\n" if warns.get("doi") else "")
            + f"@{kind}{{{key},\n{body}\n}}\n")
    return text, warns, key


def doi_converge(ref):
    """Second chance: re-derive a REGISTERED DOI from the record's own metadata.
    Returns (doi, note). Nothing is accepted unless doi.org confirms it."""
    title = ref.get("title") or ""
    queries, parts = [], [title, (ref.get("authors") or "").replace(";", " "),
                          str(ref.get("year") or ""), ref.get("journal") or ""]
    full = " ".join(x for x in parts if x).strip()
    if full:
        queries.append(full)
    if title and title not in queries:
        queries.append(title)
    notes = []
    for q in queries:
        best, ranked, nt = best_doi(q)
        notes.extend(n for n in nt if "scholar" not in n)
        for c in ([best] if best else []) + ranked[:6]:
            d = c.get("doi")
            score = max(c.get("score", 0), _sim(title, c.get("title", "")))
            if d and score >= 0.60 and doi_registered(d):
                return d, (f"converged via {c.get('source', '?')} on query "
                           f"'{q[:70]}' (title score {score:.2f})")
    return None, ("; ".join(dict.fromkeys(notes))[:300] or "no candidate above 0.60")


def problem_md(entry, reason, convergence=""):
    """Human-readable stand-in for the missing .bib — the 'hard obstacle'."""
    pdf = entry.get("pdf") or ""
    stem = os.path.splitext(os.path.basename(pdf))[0]
    return "\n".join([
        "# ACTION REQUISE — DOI non vérifié",
        "",
        "> **Aucun `.bib` n'a été créé pour cette référence.**",
        f"> Raison : {reason}.",
        "> La convergence du DOI a été tentée (recherche par titre/auteurs/revue puis",
        "> validation auprès de doi.org) et n'a rien donné de fiable.",
        "> Un `.bib` sans DOI validé produirait une référence non traçable : à corriger",
        "> manuellement avant tout import dans Zotero.",
        "",
        f"- **Titre** : {entry.get('title', '')}",
        f"- **Auteurs** : {entry.get('authors', '') or '—'}",
        f"- **Année** : {entry.get('year', '') or '—'}",
        f"- **Support** : {entry.get('journal', '') or entry.get('publisher', '') or '—'}",
        f"- **Type** : {entry.get('type', '') or '—'}",
        f"- **DOI du record** : `{entry.get('doi') or '—'}`  ({reason})",
        f"- **Convergence DOI** : {convergence or 'aucun candidat enregistré à doi.org'}",
        f"- **Record Beluga** : {entry.get('permalink', '') or '—'}",
        f"- **PDF** : `{os.path.basename(pdf)}`",
        "",
        "## Corriger",
        "",
        "1. Trouver le DOI (page éditeur, Beluga, Crossref, `python biblio.py doi \"<citation>\"`).",
        "2. Le fixer puis régénérer le `.bib` :",
        "",
        "```",
        f'python biblio.py bib "<dossier>" --fix-doi "{stem}=10.XXXX/yyyy"',
        "```",
        "",
        "Ce `.md` est alors supprimé et le `.bib` écrit.",
        ""])


def write_needs_doi(dest, entries):
    """Folder-level alarm: one visible file listing every reference without a verified DOI."""
    blocked = [e for e in entries if e.get("needs_doi")]
    path = os.path.join(dest, "NEEDS_DOI.md")
    if not blocked:
        if os.path.exists(path):
            os.remove(path)
        return None
    lines = ["# ACTION REQUISE — références sans DOI vérifié", "",
             f"**{len(blocked)}** référence(s) ont un PDF mais **pas de `.bib`** : DOI absent ou non",
             "enregistré auprès de doi.org, et la convergence automatique a échoué.", "",
             "| Fichier de travail | Référence | DOI du record |", "|---|---|---|"]
    for e in blocked:
        t = (e.get("title") or "")[:70].replace("|", "/")
        lines.append(f"| `{os.path.basename(e['needs_doi'])}` | {t} | `{e.get('doi') or '—'}` |")
    lines += ["", "Correction : `python biblio.py bib \"<dossier>\" --fix-doi \"<racine_pdf>=10.XXXX/yyyy\"`", ""]
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    return path


def write_bib(dest, entry):
    """Write <pdf stem>.bib next to the PDF. If no REGISTERED DOI can be established:
    one convergence retry, then no .bib at all — a <pdf stem>.md carrying the problem."""
    pdf = entry.get("pdf")
    if not pdf:
        return None
    text, warns, key = build_bibtex(entry)
    if warns.get("doi") and not entry.get("doi_forced"):
        doi, note = doi_converge(entry)
        entry["doi_convergence"] = note
        if doi:
            print(f"   ~ doi recovered: {doi}  ({note})")
            entry["doi"] = doi
            text, warns, key = build_bibtex(entry)
    path = os.path.splitext(pdf)[0] + ".bib"
    md = os.path.splitext(pdf)[0] + ".md"
    if warns.get("doi"):                       # hard stop: no .bib, visible .md instead
        with open(md, "w", encoding="utf-8") as f:
            f.write(problem_md(entry, warns["doi"], entry.get("doi_convergence", "")))
        if os.path.exists(path):
            os.remove(path)
        entry["bib"] = None
        entry["needs_doi"] = md
        entry["bib_warnings"] = warns
        print(f"!! NO .bib (no verified DOI) -> {os.path.basename(md)}", file=sys.stderr)
        return None
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    if os.path.exists(md):
        os.remove(md)
    entry["bib"] = path
    entry["bib_key"] = key
    entry.pop("needs_doi", None)
    if warns:
        entry["bib_warnings"] = warns
    return path


def cmd_bib(a):
    """(Re)build a .bib beside every PDF listed in fetch_report.json."""
    rep = a.src if a.src.endswith(".json") else os.path.join(a.src, "fetch_report.json")
    with open(rep, encoding="utf-8") as f:
        entries = json.load(f)
    if getattr(a, "fix_doi", None):
        stems = {os.path.splitext(os.path.basename(e["pdf"]))[0]: e for e in entries if e.get("pdf")}
        for spec in a.fix_doi:
            stem, _, doi = spec.partition("=")
            stem = os.path.splitext(os.path.basename(stem.strip().strip('"')))[0]
            doi = _clean_doi(doi.strip().strip('"'))
            e = stems.get(stem)
            if not e:
                print(f"!! --fix-doi: no PDF entry with stem {stem}", file=sys.stderr)
                continue
            e["doi"], e["doi_forced"] = doi, "manual --fix-doi"
            print(f"forced doi={doi} on {stem}")
    n = blocked = 0
    for e in entries:
        if e.get("pdf") and os.path.exists(e["pdf"]):
            p = write_bib(os.path.dirname(e["pdf"]), e)
            if p:
                n += 1
                print(f"{os.path.basename(p)}  key={e['bib_key']}")
            else:
                blocked += 1
    dest = a.src if os.path.isdir(a.src) else os.path.dirname(entries[0].get("pdf") or a.src)
    with open(rep, "w", encoding="utf-8") as f:
        json.dump(entries, f, ensure_ascii=False, indent=1)
    alarm = write_needs_doi(dest, entries)
    print(f"{n} .bib written, {blocked} blocked (no verified DOI)")
    if alarm:
        print(f"!! {blocked} reference(s) WITHOUT .bib -> {alarm} (read it)", file=sys.stderr)


def cmd_text(a):
    exe = find_pdftotext()
    if not exe:
        die("pdftotext not found (MiKTeX/poppler). Install poppler-utils.")
    n = 0
    for f in sorted(os.listdir(a.dest)):
        if not f.lower().endswith(".pdf"):
            continue
        src = os.path.join(a.dest, f)
        txt = os.path.join(a.dest, f[:-4] + ".txt")
        subprocess.run([exe, "-q", "-enc", "UTF-8", src, txt], check=False)
        if os.path.exists(txt):
            n += 1
        time.sleep(0.05)
    print(f"{n} .txt written in {a.dest}")
    return a.dest


def cmd_all(a):
    out = a.dest
    os.makedirs(out, exist_ok=True)
    cmd_search(argparse.Namespace(query=a.query, n=a.n, out=out,
                                  source=getattr(a, "source", "beluga"),
                                  filter=getattr(a, "filter", ""), year=getattr(a, "year", ""),
                                  oa_only=getattr(a, "oa_only", False),
                                  sort=getattr(a, "sort", ""), author=getattr(a, "author", ""),
                                  page=1))
    cmd_fetch(argparse.Namespace(src=out, dest=out, no_institution=getattr(a, "no_institution", False),
                                 no_bib=getattr(a, "no_bib", False)))
    cmd_text(argparse.Namespace(dest=out))


def main():
    ap = argparse.ArgumentParser(description="Beluga search + full-text fetch")
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("search", help="query a source and write refs.json/refs.csv/refs.bib")
    s.add_argument("query"); s.add_argument("-n", type=int, default=20); s.add_argument("-o", "--out")
    s.add_argument("--source", choices=["beluga", "openalex"], default="beluga",
                   help="beluga (default, catalogue) or openalex (open metadata + OA pointers)")
    s.add_argument("--filter", default="",
                   help="openalex only: raw filter list, e.g. type:article,primary_location.source.issn:0045-7825")
    s.add_argument("--year", default="", help="openalex only: publication_year or range (2020-2026)")
    s.add_argument("--oa-only", action="store_true", help="openalex only: is_oa:true")
    s.add_argument("--sort", default="", help="openalex only: e.g. cited_by_count:desc")
    s.add_argument("--author", default="", help="openalex only: author name, resolved to an author id")
    s.add_argument("--page", type=int, default=1, help="openalex only: page (200 per page max)")
    s.set_defaults(fn=cmd_search)

    f = sub.add_parser("fetch", help="download PDFs for refs.json")
    f.add_argument("src"); f.add_argument("-d", "--dest")
    f.add_argument("--no-institution", action="store_true")
    f.add_argument("--no-bib", action="store_true")
    f.set_defaults(fn=cmd_fetch)

    g = sub.add_parser("get", help="citation/query -> DOI lookup + beluga fetch into DEST")
    g.add_argument("query"); g.add_argument("-n", type=int, default=1)
    g.add_argument("-d", "--dest", required=True)
    g.add_argument("--no-doi-lookup", action="store_true")
    g.add_argument("--no-institution", action="store_true")
    g.add_argument("--no-bib", action="store_true")
    g.set_defaults(fn=cmd_get)

    d = sub.add_parser("doi", help="citation -> DOI (scholar, crossref, openalex, pubmed)")
    d.add_argument("query")
    d.add_argument("--engine", choices=list(ENGINES), help="force one engine")
    d.add_argument("-o", "--out")
    d.set_defaults(fn=cmd_doi)

    t = sub.add_parser("text", help="pdftotext every PDF in a folder")
    t.add_argument("dest"); t.set_defaults(fn=cmd_text)

    bb = sub.add_parser("bib", help="(re)build a verified .bib beside each PDF (fetch_report.json)")
    bb.add_argument("src")
    bb.add_argument("--fix-doi", action="append", metavar="STEM=DOI",
                    help="force a DOI for one PDF stem, then rebuild its .bib (repeatable)")
    bb.set_defaults(fn=cmd_bib)

    al = sub.add_parser("all", help="search + fetch + text into one folder")
    al.add_argument("query"); al.add_argument("-n", type=int, default=10)
    al.add_argument("-d", "--dest", required=True)
    al.add_argument("--source", choices=["beluga", "openalex"], default="beluga")
    al.add_argument("--filter", default=""); al.add_argument("--year", default="")
    al.add_argument("--oa-only", action="store_true"); al.add_argument("--sort", default="")
    al.add_argument("--author", default="")
    al.add_argument("--no-institution", action="store_true"); al.add_argument("--no-bib", action="store_true")
    al.set_defaults(fn=cmd_all)

    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
