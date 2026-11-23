# Headless runs and macros

## `freecadcmd` — the headless interpreter

```powershell
$fc = "C:\Users\connessn\AppData\Local\Programs\FreeCAD 1.1\bin"
& "$fc\freecadcmd.exe" script.py arg1 arg2      # exit code = the script's sys.exit()
& "$fc\freecadcmd.exe" --version                # FreeCAD 1.1.4 Revision 20260928
```

Measured argv, on 1.1.4:

```
freecadcmd.exe script.py arg      ->  sys.argv = ['...\\freecadcmd.exe', 'script.py', 'arg']
                                       __name__  = 'script'      (module basename)
```

### The eight rules

1. **Arguments start at `sys.argv[2]`** — `argv[1]` is your own script path.
2. **`--anything` is consumed by FreeCAD's CLI.** `script.py --json out.json`
   makes FreeCAD print its usage text and run *nothing*. Use `key=value` tokens
   (`json=out.json`, `limit=200`) or put the values in an environment variable.
3. **There is no `__main__`.** Guarding a headless script with
   `if __name__ == "__main__":` disables it silently.
4. **Flush stdout** (`sys.stdout.flush()` before exit) or the output is lost.
5. **A path-looking argument is opened by FreeCAD too**, but only after the script
   starts — so `FreeCAD.ActiveDocument` is `None` at import time. Open explicitly:
   `doc = FreeCAD.getDocument(FreeCAD.openDocument(path).Name)`.

6. **An uncaught exception costs you the traceback AND doubles the output.**
   Measured on 1.1.4: a script that raises prints its output **twice**, then a
   single line `Exception while processing file: <script> ['NoneType' object has
   no attribute 'Name']`. FreeCAD imports the file (exception aborts the import),
   then runs it as a macro (exception again) — so the doubled block *is* the
   signature of the crash, not of a double `main()`. Always wrap the entry point
   and print the traceback to **stdout**:

   ```python
   try:
       main()
   except SystemExit:
       raise
   except Exception:
       import traceback
       traceback.print_exc(file=sys.stdout)
       sys.stdout.flush()
       sys.exit(3)
   ```

7. **A `key=value` token whose value looks like a file is still imported.**
   `json=C:\temp\probe.json` ends with a known extension → after the script
   FreeCAD hands the *whole token* to the importer (`OSError: [Errno 22] Invalid
   argument: 'json=C:/temp/probe.json'` from `Fem/feminout/importYamlJsonMesh.py`).
   Any token containing `\` or `:` is treated as a document as well. That is
   harmless when it is the same `.FCStd` your script already opened (measured on
   the 178-object part: 13.9 s, one import block, with or without the argument),
   but a foreign format (`.json`, `.step`, `.stl`) goes to its own importer and
   raises the `OSError` above. → flags carry no path (`json=1`); the model path may
   travel in `FC_MODEL=` when you want none of it.

8. **Filter the progress bar, or it fills the transcript.** The clean capture:

   ```powershell
   $env:FC_MODEL = "C:\path\model.FCStd"
   & "$fc\freecadcmd.exe" "<skill>\scripts\fc_probe.py" detail=summary 2>&1 |
     Where-Object {$_ -notmatch '\((\d+) %\)|^Postprocessing|^Importing'}
   ```

   and grep with `rg.exe` (`~/.pi/agent/bin`) rather than `Select-String`, whose
   ANSI match highlighting turns 10 lines into 2 kB of escape codes.

### What needs the GUI and cannot be headless

`FreeCADGui` exists as a stub under `freecadcmd`; `updateGui`, `getMainWindow`,
`ViewObject`, `saveImage`, camera nodes and TechDraw page rendering are missing
or inert. Anything visual must run inside `freecad.exe`:

- through the MCP server's `execute_code` (`mcp-workflow.md`), or
- through a small XML-RPC bridge you launch from PowerShell, or
- as an `.FCMacro` the user clicks.

A bridge pattern that works well: a ~40-line XML-RPC client (`rpc.py`) that sends
the *contents* of a script file to the GUI process, prints only the non-empty
keys of the reply (`success`, `output`, `error`) and exits non-zero unless
`success`. Two consequences to design for:

- **exceptions vanish**: many bridges capture stdout only, so a traceback written
  to stderr is lost and the call looks successful. Every probe's `except` block
  must `traceback.print_exc(file=sys.stdout)`.
- **non-ASCII is mangled** on the way back (`Ø` arrives as `?`), so never assert
  on a unit symbol inside a transcript returned by RPC.

### Capturing FreeCAD's own messages does not work

`FreeCAD.Console` in 1.1.4 is `__FreeCADConsole__` and it has **no**
`AddObserver` and no `GetLog` — both raise `AttributeError`, so a plan to hook
the console and collect recompute errors is a dead end. What works:

- `FreeCAD.Console.PrintMessage/PrintWarning/PrintError` to *emit*;
- your own `print()` (captured by the bridge) for your own diagnostics;
- to read FreeCAD's messages, grab the Report-view text widget from the GUI
  (`mw.findChildren(QtWidgets.QTextEdit)`) after the run.

## Resolving a document without guessing

`FreeCAD.getDocument(name)` **raises** `NameError: Unknown document 'x'` instead
of returning `None`, and a document opened twice (or two files sharing an
internal name) can appear under a `_` suffixed name — so a probe that expects
`'plate_blind'` finds nothing while the GUI actually holds a document called
`Unnamed`. Resolve by path, never by memory:

```python
def find_open(path):
    want = os.path.normcase(os.path.abspath(path))
    for doc in FreeCAD.listDocuments().values():
        if doc.FileName and os.path.normcase(os.path.abspath(doc.FileName)) == want:
            return doc                        # already open, whatever its Name
    return FreeCAD.openDocument(path)
```

## Macros — where FreeCAD looks

Measured on this box:

| path | scanned? |
|---|---|
| `%APPDATA%\FreeCAD\v1-1\Macro` = `FreeCAD.getUserMacroDir(True)` | **yes** — this is the only user macro folder |
| `%APPDATA%\Roaming\FreeCAD\Macro` (the legacy path) | **no** (a sentinel file there never appeared in Macro → Macros…) |
| subfolders of the macro dir | **no** — not listed as macros by `Std_DlgMacroExecute` |
| `%APPDATA%\FreeCAD\v1-1\Mod\<Addon>` | yes, as an *addon/workbench* |

An upgrade installs to a new `vX-Y` directory, so hard-coded paths inside a macro
break. Layout that survives it:

```
%APPDATA%\FreeCAD\v1-1\Macro\
├── MyMacro.FCMacro                <- visible in Macro > Macros..., at the ROOT
└── MyMacro\                       <- library, parts, out/ (not listed as a macro)
    ├── my_library.py
    ├── parts\
    └── out\
```

Self-locating library resolution, in order, with an error that lists every path
tried plus the branch it came from:

1. `LIB_DIR_OVERRIDE` in `globals()`;
2. next to the macro — `globals()['__file__']`, else `getUserMacroDir(True)`,
   else `getUserMacroDir(False)`;
3. `%APPDATA%\FreeCAD\Mod\<Name>`;
4. newest-first glob of `%APPDATA%\FreeCAD\v*\Macro\<Name>`.

Two installed copies of the same macro are a staleness hazard (the user runs the
old one); delete duplicates *after* zipping.

## Versioning a macro

- make the library folder a **git repo**; `core.autocrlf=true` would rewrite line
  endings on checkout and silently break any hash table of the files, so pin
  `core.autocrlf=false` (or add `.gitattributes`);
- put the `.FCMacro` **inside** the repo too, otherwise the artifact the user
  actually runs is versioned by nothing;
- one accepted version = one commit + one `git tag` + one zip in `Downloads`
  (macro + library + a README of the check commands), with the macro's SHA256
  recorded in the answer;
- keep the whole regression suite runnable from the installed folder, since that
  is the copy the user runs.

## Editing scripts without breaking them (PowerShell)

Three shell traps cost this project turns again and again while patching Python
source. They are not FreeCAD bugs, but they block FreeCAD work:

1. **bash heredocs do not exist**: `python - <<'PY' … PY` dies with
   `ParserError: Spécification de fichier manquante après l'opérateur de
   redirection` (the bash tool here is a PowerShell backend).
2. **`python -c "…"` with nested quotes breaks**: escaped quotes collapse into a
   line continuation (`SyntaxError: unterminated string literal`), and a regex
   character class such as `([0-9a-f]{64})` triggers `ParserError: Nom de type
   manquant après "["`.
3. **`.Replace()` on PowerShell itself breaks** as soon as its argument contains
   `%s`, a double quote or a backtick → `ParserError: Parenthèse fermante
   manquante`.

Working pattern: write the patch as a small `.py` file, run it with `python`, and
assert the anchor exists so a silent no-match cannot pass for a fix:

```python
p = r"C:\path\file.py"
s = open(p, encoding="utf-8").read()
old, new = "…exact current text…", "…replacement…"
assert old in s, "anchor not found -- the file changed, re-read it"
open(p, "w", encoding="utf-8", newline="\n").write(s.replace(old, new, 1))
```

After any source patch run `python -m py_compile file.py` (or `ast.parse`)
before the expensive check, so a syntax error costs one second, not a run.

## Macro hygiene that users notice

- never `save()` the user's document from macro code; if the macro changes the
  document, say so and offer an explicit button;
- read-only work must leave the object list **and the file SHA256** unchanged —
  assert both, then the claim is checkable;
- a `QDockWidget` found by `objectName` is reused on re-run instead of stacking a
  second panel;
- closing the panel must clear every visual change (labels, highlights, draw
  style) — anything left behind is perceived as a bug.
