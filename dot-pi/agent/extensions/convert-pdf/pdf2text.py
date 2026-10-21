#!/usr/bin/env python3
"""pdf2text.py — recursively convert all PDFs in a folder tree to .txt files.

Usage:
    python pdf2text.py <folder> [--force] [--out DIR]

Behaviour:
    * Recurses through <folder> and every subfolder.
    * Each <name>.pdf -> <name>.txt (UTF-8) written next to the PDF by
      default, or under --out mirroring the subfolder layout. The sidecar
      CONTENT is Markdown (headings/tables/bold) from pymupdf4llm, while
      the file name stays .txt — indexed unchanged by pi-local-rag, but
      now carrying real section structure.
    * AUTO-UPGRADE (skip rule): a sidecar is skipped only when CURRENT —
      non-empty, carrying the line-1 PDF2TEXT_MARKER (pymupdf4llm markdown
      build) AND not older than its PDF. Legacy plain-text sidecars (written
      before the pymupdf4llm upgrade) and sidecars whose PDF changed are
      re-converted WITHOUT --force, so a plain `/rag refresh` upgrades a whole
      tree on its own; --force still re-does everything unconditionally.
    * pymupdf AND pymupdf4llm are auto-installed (pip, PINNED via the
      bundled requirements.txt) at startup if missing; if pymupdf4llm
      still cannot be imported the run CONTINUES in plain-text mode with a
      printed [warn] line — this script never converts fewer files than the
      previous plain-text converter.
    * Ctrl+C (or console close) aborts gracefully: current file is not
      started again, a summary is printed, exit code = 130.
    * A failing PDF is reported and the run continues with the next file.
"""

import argparse
import subprocess
import sys
import time
from pathlib import Path


def _import_pymupdf():
    """Import the pymupdf module (prefer the modern name, fitz as legacy fallback)."""
    try:
        import pymupdf
        return pymupdf
    except ImportError:
        import fitz  # legacy alias, older pymupdf versions
        return fitz


def ensure_pymupdf():
    """Import pymupdf, auto-installing it via pip if absent."""
    try:
        return _import_pymupdf()
    except ImportError:
        pass
    print("[setup] pymupdf not found - auto-installing via pip ...")
    try:
        subprocess.check_call(
            [sys.executable, "-m", "pip", "install",
             "--disable-pip-version-check", "pymupdf"]
        )
    except subprocess.CalledProcessError as e:
        sys.exit(f"[setup] FAILED to auto-install pymupdf (pip exit code {e.returncode}).\n"
                 f"        Install it manually with:\n"
                 f"            {sys.executable} -m pip install pymupdf")
    try:
        return _import_pymupdf()
    except ImportError:
        sys.exit("[setup] pymupdf was installed but is still not importable.\n"
                 "        Close this script and run it again (fresh interpreter).")


# PIN RULE (bundle contract, duplicated in requirements.txt + README.md):
# NEVER resolve to 2.0 — PyPI's pymupdf4llm 2.0 (verified 2026-10-21) is a
# 904-byte EMPTY stub wheel (dist-info only, no importable package), so a bare
# `pip install pymupdf4llm` silently yields an unimportable install. 1.28.2 is
# the last real release, versioned in lockstep with pymupdf itself.
PYMUPDF4LLM_PIN = "pymupdf4llm==1.28.2"


# Sidecar format marker — FIRST line of every sidecar this converter writes.
# Presence = "this .txt was produced by the pymupdf4llm (markdown) build";
# pre-upgrade sidecars lack it and are auto-re-converted without --force.
# An HTML comment is legal Markdown and invisible in rendered output.
PDF2TEXT_MARKER = "<!-- pdf2text v2: markdown sidecar via pymupdf4llm -->"


def should_convert(pdf, out_path, force):
    """Decide for ONE pdf: (convert?, reason).

    Auto-upgrade contract: a sidecar is current only when it (a) exists
    non-empty, (b) carries PDF2TEXT_MARKER on line 1, and (c) is not older
    than the PDF it came from. Legacy plain-text sidecars (pre-pymupdf4llm)
    and stale sidecars (PDF updated after conversion) are therefore re-made
    WITHOUT --force — a plain `/rag refresh` upgrades the whole tree alone.
    """
    if force:
        return True, "forced"
    try:
        if not out_path.exists() or out_path.stat().st_size == 0:
            return True, "new sidecar"
        with out_path.open("rb") as fh:
            head = fh.read(200)
        if PDF2TEXT_MARKER.encode("utf-8") not in head:
            return True, "upgrading legacy sidecar"
        if pdf.stat().st_mtime > out_path.stat().st_mtime:
            return True, "pdf newer than sidecar"
    except OSError as e:
        return True, f"stat/read failed: {e}"
    return False, "up to date"


def ensure_pymupdf4llm():
    """Import pymupdf4llm, auto-installing the pinned wheel via pip if missing.

    NEVER exits and NEVER raises — the caller degrades to plain extraction so
    a build converts NO LESS than before. Returns (module | None, warn_note);
    when module is None, warn_note carries the full diagnostics (original
    import error, pip exit code, exact manual-fix command) so a failure is
    actionable from the log alone.
    """
    try:
        import pymupdf4llm
        return pymupdf4llm, None
    except ImportError as first:
        print(f"[setup] pymupdf4llm not found - auto-installing pinned wheel ({PYMUPDF4LLM_PIN}) ...")
        req = Path(__file__).with_name("requirements.txt")
        try:
            subprocess.check_call(
                [sys.executable, "-m", "pip", "install",
                 "--disable-pip-version-check", PYMUPDF4LLM_PIN]
            )
        except subprocess.CalledProcessError as e:
            return None, (f"auto-install FAILED (pip exit {e.returncode}); first import error: "
                          f"{first!r}; manual fix: {sys.executable} -m pip install -r {req}")
        try:
            import pymupdf4llm
            return pymupdf4llm, None
        except ImportError as second:
            return None, (f"installed but still not importable: {second!r}; manual fix: "
                          f"{sys.executable} -m pip install {PYMUPDF4LLM_PIN} (requirements: {req})")


def main():
    ap = argparse.ArgumentParser(
        description="Recursively convert every .pdf in a folder tree to .txt (pymupdf).",
        formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("folder", help="root folder to scan recursively for *.pdf")
    ap.add_argument("--force", action="store_true",
                    help="re-convert even if the .txt already exists")
    ap.add_argument("--out", metavar="DIR",
                    help="write .txt under DIR (mirrors subfolder layout) "
                         "instead of next to each PDF")
    args = ap.parse_args()

    root = Path(args.folder).expanduser().resolve()
    if not root.is_dir():
        sys.exit(f"error: not a folder: {root}")
    out_root = Path(args.out).expanduser().resolve() if args.out else None
    if out_root:
        out_root.mkdir(parents=True, exist_ok=True)

    fitz = ensure_pymupdf()
    mdmod, md_note = ensure_pymupdf4llm()
    if md_note:
        print(f"[warn] pymupdf4llm unusable - plain-text mode: {md_note}")
    how = f"pymupdf4llm {mdmod.__version__} -> markdown" if mdmod else "plain text (fallback)"
    print(f"pdf2text | pymupdf {fitz.__version__} | converter: {how}")
    print(f"root  : {root}")
    mode = "FORCE (overwrite existing .txt)" if args.force else "skip existing .txt"
    where = f"output: {out_root} (mirrors layout)" if out_root else "output: next to each PDF"
    print(f"mode  : {mode}")
    print(f"      : {where}")
    print("-" * 72)

    pdfs = sorted(root.rglob("*.pdf"))
    if not pdfs:
        print("no .pdf files found - nothing to do.")
        return
    total = len(pdfs)
    print(f"found : {total} PDF file(s) in this folder tree\n")

    ok = skipped = failed = 0
    aborted = False
    t0 = time.time()
    try:
        for i, pdf in enumerate(pdfs, 1):
            rel = pdf.relative_to(root)
            # NOTE: pi-port fix — the donor (Observation_only) computed
            # `out_root / rel` here, writing the extracted TEXT into a file still
            # named *.pdf. Apply the .txt suffix in the --out branch too.
            out_path = (out_root / rel).with_suffix(".txt") if out_root else pdf.with_suffix(".txt")

            convert, reason = should_convert(pdf, out_path, args.force)
            if not convert:
                skipped += 1
                print(f"[{i:>4}/{total}] SKIP (current)   {rel}")
                continue

            out_path.parent.mkdir(parents=True, exist_ok=True)
            print(f"[{i:>4}/{total}] converting      {rel} ...", end="", flush=True)
            t1 = time.time()
            warn = ""
            try:
                doc = fitz.open(pdf)
                try:
                    pages = doc.page_count
                    text = None
                    if mdmod is not None:
                        try:
                            text = mdmod.to_markdown(str(pdf))
                        except Exception as e2:
                            # A per-file markdown failure must NEVER drop the PDF
                            # (the "no silent PDF skips" contract): fall through
                            # to plain extraction and flag it on the same line.
                            warn = f"   [warn] pymupdf4llm failed ({type(e2).__name__}: {e2}) -> plain-text fallback"
                    if text is None:
                        text = "\n".join(page.get_text() for page in doc)
                finally:
                    doc.close()
            except Exception as e:
                failed += 1
                print(f"\n          ERROR: {type(e).__name__}: {e}  -> skipping this file")
                continue

            out_path.write_text(PDF2TEXT_MARKER + "\n" + text,
                                encoding="utf-8", errors="replace")
            nchars = len(text)
            kbytes = out_path.stat().st_size / 1024
            if nchars == 0:
                warn += "   [warn] 0 chars extracted - probably a SCANNED pdf (needs OCR)"
            note = "" if reason in ("new sidecar", "forced") else f"   [{reason}]"
            print(f" {pages} pages -> {nchars:,} chars "
                  f"({kbytes:,.0f} KB) in {time.time() - t1:.1f} s{warn}{note}")
            ok += 1
    except KeyboardInterrupt:
        aborted = True
        print("\n\n[abort] Ctrl+C received - stopping now (no further files will be started).")

    dt = time.time() - t0
    not_attempted = total - ok - skipped - failed
    print("-" * 72)
    if aborted:
        print(f"ABORTED : {ok} converted, {skipped} skipped, {failed} failed "
              f"(of {total} found, {not_attempted} never started) in {dt:.1f} s")
    else:
        print(f"DONE    : {ok} converted, {skipped} skipped, {failed} failed "
              f"(of {total} found) in {dt:.1f} s")
    sys.exit(130 if aborted else (1 if failed else 0))


if __name__ == "__main__":
    main()
