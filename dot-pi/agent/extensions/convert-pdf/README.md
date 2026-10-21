# convert-pdf — bundled PDF → Markdown-sidecar converter for pi

`pdf2text.py` recursively converts every `*.pdf` under a folder tree into a
sibling `*.txt` sidecar (UTF-8). Since the pymupdf4llm upgrade the sidecar
**content is Markdown** (headings `#`, tables `|…|`, bold) while the file
name stays `.txt` — so `pi-local-rag` walks it unchanged but gains real
section structure (heading-aware chunk expansion).

## Install

Everything needed is in this folder:

```powershell
python -m pip install -r requirements.txt   # manual route
python pdf2text.py <folder>                 # auto route: installs the pin on first run
```

Dependencies are **pinned**: `pymupdf4llm==1.28.2`.
PyPI's `2.0` release is an empty 904-byte stub wheel — never install the bare
name, never relax the pin (see comments in `requirements.txt`).

## Usage

```
python pdf2text.py <folder> [--force] [--out DIR]
```

- only **current** sidecars are skipped — i.e. non-empty, carrying the line-1
  `PDF2TEXT_MARKER` **and** not older than its source PDF. Legacy plain-text
  sidecars (pre-pymupdf4llm) and sidecars whose PDF changed are re-converted
  automatically on any run, so `/rag refresh` alone upgrades a whole tree;
  `--force` re-does everything unconditionally
- per-file failure prints `ERROR: …` and the run continues
- if `pymupdf4llm` cannot be installed/imported, the script degrades to
  plain `page.get_text()` extraction with a printed `[warn]` — it never
  converts less than the previous plain-text version
- final line: `DONE    : X converted, Y skipped, Z failed (of N found) …`
  (contract parsed by `pi-local-rag/index.ts` `parsePdf2TextOutput` —
  keep the `converting … / ERROR: / found : / DONE|ABORTED` line shapes)

Also wired as the `/convert_pdf <folder>` pi command (`index.ts`), and run
automatically as the PDF pre-step of every `pi-local-rag` build.