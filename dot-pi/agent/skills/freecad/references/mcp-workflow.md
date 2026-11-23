# FreeCAD through the MCP server — build, then SHOW

Read this when the work goes through `mcp__freecad__*` tools (a deferred tool
surface, RPC on 127.0.0.1:9875) or when a document's tree is full but the 3D view
is empty. The API itself (Part/PartDesign/Sketcher), headless runs, macros and
proof of a parameter change live in `../SKILL.md` and the other references.

The hard part is not building geometry, it is that a FreeCAD document can hold a
perfect model that **the user cannot see**. This reference ends with proof of
visibility, not with a saved file.

Non-negotiables (each one cost a full debugging round on this machine):

1. **The freecad tools are DEFERRED.** Call `tool_search("freecad …")` once per
   session before the first `mcp__freecad__*` call, otherwise you invent tool names.
2. **`execute_code` runs on the GUI thread.** `FreeCADGui`, `ViewObject`,
   `saveImage`, `recompute` all work there. `execute_code_async` (background
   thread) must never touch the document or the GUI.
3. **A file saved by `freecadcmd`/headless has no `GuiDocument.xml`** → reopened in
   the GUI the tree is full and the 3D view is empty. The deliverable is saved with
   `doc.save()` **from the GUI process** (i.e. from `execute_code`).
4. **`Visibility = True` is not proof of being drawn — and neither is `get_view`.**
   Three flag-invisible causes were measured on 1.1.4: (a) a hidden `App::Part`
   hides **all** its children, (b) `DisplayModeBody="Through"` renders nothing for a
   body built outside the GUI (`"Tip"` fixes it), (c) a camera saved while the view
   was empty reopens blank (`height`≈4 mm, near/far a 0.5 mm slab). `show_parts.py`
   checks all three and prints `CAMERA-OK`/`CAMERA-BAD`; the final proof is a
   **screenshot of the file opened at startup**, not of the live session.
5. **Screenshots come from the tab in front.** If the *Start* page or a TechDraw
   page is in front, the server answers `The tab in front is not a 3D view …` and
   nothing is captured. Front the document first.
6. **Back up before writing** (`Copy-Item *.FCStd *.bak_<date>`) and never modify
   a file the user named as reference.

---

## Step 0 — preconditions (30 s)

```powershell
# tool surface: deferred tools must be loaded first
tool_search("freecad create_object execute_code get_view")
```

Then in order, and stop at the first failure:

| call | healthy answer | if it fails |
|---|---|---|
| `mcp__freecad__get_rpc_status` | `version_check: ok`, no `stuck` | FreeCAD closed or RPC off |
| `mcp__freecad__list_documents` | list (possibly empty) | same — see below |

Failure signature: **any** tool answers `Error executing tool <name>` /
`[WinError 10061] Aucune connexion n'a pu être établie … refusée` (the text is
localized — the constant part is WinError 10061) =
the XML-RPC server is not listening on 9875.

On this box it starts **by itself**: `freecad_mcp_settings.json` in
`%APPDATA%\FreeCAD\v1-1\` has `"auto_start_rpc": true` and `InitGui.py` arms it
with a `QTimer.singleShot` at GUI startup, so launching
`"<FreeCAD>\bin\freecad.exe"` is enough — the port answers ~45 s later with no
user click (verified: `Test-NetConnection 127.0.0.1 -Port 9875` → True while the
GUI is up, and running `freecad-mcp` server processes prove nothing — that is only
the client stub). If it still does not answer, start it manually in the GUI:
workbench *MCP Addon* → **Start RPC Server**, or set the auto-start toggle.
A *cold* `uvx` start may need ~10 s before the first call succeeds — retry once.

## Step 1 — open or create the document

- Existing file → `FreeCAD.openDocument(path)` inside `execute_code` (there is no
  `open_document` tool). Real path goes through the App, not the GUI.
- New file → `mcp__freecad__create_document(name)`, or `FreeCAD.newDocument()`.
- **Document-name trap:** opening a file whose basename is already open yields
  `_<name>`; `FreeCAD.ActiveDocument` may be a *different* document than the one
  you are editing. Always resolve explicitly: `doc = FreeCAD.getDocument(name)`
  then `FreeCAD.setActiveDocument(doc.Name)`, `FreeCAD.ActiveDocument = doc`,
  `FreeCADGui.ActiveDocument = FreeCADGui.getDocument(doc.Name)`.
- Reopen after an external write (a `freecadcmd` script, a git checkout):
  `mcp__freecad__reload_document(doc_name)` — the GUI copy is otherwise stale.

## Step 2 — front the 3D view (before ANY screenshot)

```python
from PySide import QtWidgets
mw = FreeCADGui.getMainWindow()
stem = doc.FileName.replace("\\", "/").rsplit("/", 1)[-1].rsplit(".", 1)[0]
for sub in mw.findChildren(QtWidgets.QMdiSubWindow):
    if (sub.windowTitle() or "").strip() == "Start":
        sub.close()                                  # the Start page steals the capture
for sub in mw.findChildren(QtWidgets.QMdiSubWindow):
    title = sub.windowTitle() or ""
    if doc.Name in title or (stem and stem[:12] in title):
        mw.setActiveSubWindow(sub)
        sub.widget().setFocus()
```

`mw.activateWindow(); mw.raise_(); FreeCADGui.updateGui()` is harmless and helps
when FreeCAD sits behind the terminal.

## Step 3 — build the geometry

Decide by complexity, not by preference:

| situation | use |
|---|---|
| one primitive, box/cylinder/sphere/cut, Draft shape, FEM object | `create_object` / `edit_object` (`obj_properties` accepts `Placement`, `Base`, `Tool`, `Source`, `Profile`, `References`, `ViewObject.ShapeColor`, `ShapeColor`) |
| a body, a sketch chain, a mirror, a compound, a parametric build | `execute_code` with a **script file on disk** (`exec(open(path, encoding="utf-8").read())`) so it is re-runnable and diff-able |
| OCCT-heavy boolean/loft/helix that would blow the 90 s GUI budget | `execute_code_async` for the pure geometry, then hand every document/view write back to the GUI thread through the injected `commit(fn, timeout=120)` — or keep the result in a module variable and apply it in a later `execute_code` |
| long import/export (STEP, big STL) | `execute_code` with an explicit `timeout` (default GUI budget is 90 s, cap 1800) |

Rules that keep a document maintainable (and the user's own convention):

- one `App::Part` container per deliverable (single-assembly convention: pieces
  live inside it and nothing floats at document root);
- a `VarSet` (or one per piece) holds every driving dimension, sketches reference
  it by expression; **never relabel a VarSet that equations reference**;
- object names are chosen at creation (`newObject(type, name)`); `obj.Name` is
  read-only in 1.1.4 and there is no `renameObject`;
- prefer `Part::Mirroring` over `PartDesign::Mirrored` (the latter mirrors *tools*
  and returns null with empty `Originals`).

## Step 4 — validate the geometry before showing it

```python
for o in doc.Objects:
    sh = getattr(o, "Shape", None)
    if sh is None or sh.isNull() or not sh.isValid():
        print("PROBLEM", o.Name, o.TypeId, list(o.State))
```

Report per piece: `len(Shape.Solids)`, `Shape.Volume`, `Shape.BoundBox`,
`list(o.State)` (`Invalid`/`Touched` = not settled). `doc.recompute()` until
nothing is touched, then compare the total volume with the reference file when one
exists (a delta of 1e-6 relative is success; a delta of mm³ is a bug).

## Step 5 — make it visible (the actual deliverable)

Use the script, do not improvise the sweep — the pattern
`for o in doc.Objects: getattr(o, "ViewObject", None)` is required because
`App::Part`/`App::FeaturePython` objects have no `ViewObject` and no `Shape`:

```python
import os, tempfile
SKILL_DIR = r"<absolute path to this skill>"   # e.g. C:\Users\<you>\.pi\agent\skills\freecad
CONFIG = {"doc": "MyDoc",
          "keep": ["Base", "Cover", "Cover_mirror"],
          "container": "Assembly",          # made VISIBLE by default
          "colors": {"Base": [0.80, 0.82, 0.85],
                     "Cover": [0.25, 0.55, 0.85]},
          "view": "Isometric", "margin": 1.05}
exec(open(os.path.join(SKILL_DIR, "scripts", "show_parts.py"), encoding="utf-8").read())
```

`SKILL_DIR` is the folder holding this `SKILL.md`; the `execute_code` namespace
keeps it, so later steps only redefine `CONFIG`.

It hides everything outside `keep`, makes the container visible, sets
`DisplayModeBody="Tip"` on the bodies, applies colours, frames the view and prints
the resulting visible list plus the camera gate. Conventions that survived review:

- the `App::Part` container must be **visible** — a hidden container hides its
  children and the view comes out empty (`DisplayMode="Group"` draws the children
  individually, once; it does not double-draw them);
- construction geometry (halves, mirrors, raw fuses) stays hidden — it is not a
  child of the container, so nothing else needs to change;
- one distinct colour per piece, mirrored copies in a lighter shade — this is what
  makes a screenshot readable.

## Step 6 — prove it is drawn, not just flagged visible

The first proof is numeric and comes free with Step 5: `camera_gate()` compares the
fitted camera with the diagonal of the kept geometry and prints
`camera : height=… | expected diag=… | ratio=… | CAMERA-OK`.

- `CAMERA-OK` + `SHOW-OK n` → every piece is in the scene;
- `CAMERA-BAD` with a huge ratio → a piece is missing (container hidden, body in
  `Through` mode);
- `CAMERA-BAD` with `farDistance - nearDistance` a sliver (<5 % of the diagonal) →
  the scene was **empty** when the camera was fitted; the saved file reopens blank.

Optional pixel attribution (one piece at a time):

```python
CONFIG = {"doc": "MyDoc", "keep": ["Base", "Cover", "Cover_mirror"],
          "out": os.path.join(tempfile.gettempdir(), "freecad_check"),
          "view": "Isometric", "shots": ["Isometric", "Top"]}
exec(open(os.path.join(SKILL_DIR, "scripts", "verify_drawn.py"), encoding="utf-8").read())
```

It samples the viewport with `ActiveView.getObjectsInfo((x, y))`.
**Control experiment first**: on one machine/session it returned `hits=0` for every
object *and for the untouched reference file* — the probe was broken, the model was
fine. If the reference gives 0 hits, ignore this test entirely.

**Two hard limits of this test** (both verified on FreeCAD 1.1.4):

- `getObjectsInfo()` answers with the *pick buffer of the last paint*, so it is only
  valid in a call that changed **nothing**: a visibility change and a probe in the
  same `execute_code` call always come back empty. Probe the state set by the
  previous call, or run `verify_drawn.py` as its own call.
- `saveImage(..., "Framebuffer")` and `Gui::View3DInventor.grab()` return a **blank**
  image on some machines (this one included), and so does the screenshot bundled in an
  `execute_code` result. A blank image is **not** "the tool cannot capture" — it has
  happened on a healthy view *and* an empty one; cross-check before concluding.
- The authority is a **desktop screenshot of the reopened file**:
  `mcp__windows_screenshot__Screenshot` after launching `freecad.exe <file>` (see
  Step 8). `mcp__freecad__get_view` is a useful second angle when it returns pixels.

### Objects that refuse to be drawn (1.1.4)

First suspect: **`ViewObject.DisplayModeBody`**. It is not only the
`FeatureBase`-built body: on a headless-built split, two ordinary bodies (a 20-solid
`LinearPattern` body and a 1-solid 0.1 mm wafer) drew **nothing** at `"Through"` and
appeared instantly at `"Tip"`, while their neighbours drew fine at `"Through"`.
So set `"Tip"` on **every** `PartDesign::Body` of the keep-set — `Tip` shows the tip
feature's shape, which for a finished body *is* the whole piece:

```python
for o in doc.Objects:
    vo = getattr(o, "ViewObject", None)
    if vo is not None and hasattr(vo, "DisplayModeBody") and vo.Visibility:
        vo.DisplayModeBody = "Tip"
```

`Part::Mirroring` has no `DisplayModeBody` and draws normally.

**Do not add `Part::Compound` display proxies.** That advice came from misdiagnosing
the two real causes above (hidden container, `Through` mode); a proxy hides the
actual defect and costs an extra object per piece.

## Step 7 — save from the GUI (this writes the visible state)

```python
import os, shutil
path = doc.FileName
bak = path + ".bak_before_gui_save"
if not os.path.exists(bak):
    shutil.copyfile(path, bak)
out = path.replace(".FCStd", "_gui.FCStd")
if os.path.exists(out):
    os.remove(out)
doc.saveAs(out)                # fresh path: no .FCBak rename, no lock, no wipe risk
```

`doc.save()` fails with a misleading "marked as read-only" while the GUI holds the
file, and a save attempted **after** a failed save has been seen to write an empty
`ExpressionEngine` (all equations gone). So: `saveAs` a fresh path, swap the file in
with FreeCAD closed, and audit the archive first — both `GuiDocument.xml` present
**and** the expression count unchanged:

```powershell
python -c "import zipfile,re,sys; z=zipfile.ZipFile(sys.argv[1]); n=z.namelist(); x=z.read('Document.xml').decode('utf8','replace'); print('gui', 'GuiDocument.xml' in n, '| entries', len(n), '| expr', x.count('<Expression '))" path\file.FCStd
```

`expr 0` = the equations were wiped: do not ship that file.
Never hand-inject a `GuiDocument.xml` unless you must — and then **never** write
`HasExpansion="1"` without a real `<Expand>` child, which silently resets every
ViewProvider to hidden.

## Step 8 — hand over with proof

1. **Reopen the file the way the user does**: close FreeCAD, launch
   `"<FreeCAD>\bin\freecad.exe" "<file>.FCStd"` (what a double-click does), wait for a
   heavy file, then `mcp__windows_screenshot__Screenshot` and look at the 3D area.
   This is the only test that proves the *file*, and it is the step whose absence let a
   "verified" deliverable open blank. In-process reopen (`App.openDocument`) is fine for
   iterating but is **not** acceptance evidence.
2. Then `mcp__freecad__get_view(view_name="Isometric", width=1000, height=700)` plus a
   second angle (`"Top"` or `"Front"`) for the answer.
3. Leave the GUI in the state the user wants to look at: document subwindow
   frontmost, target view, `fitAll`, the keep-set visible.
4. State in the answer: file path, visible object list, per-piece solids/volume,
   what is deliberately hidden, and the backup path. If something could not be
   shown, say which object and why — do not claim success from `Visibility`.

---

## Decision table — first reaction to a symptom

| symptom | cause | fix |
|---|---|---|
| every tool: `Error executing tool …` / WinError 10061 | RPC server not started | *MCP Addon* → Start RPC Server |
| tree populated, 3D view empty, `Reading failed from embedded file: GuiDocument.xml` | file saved headless, or `HasExpansion` without `<Expand>` | reopen + set visibility + `doc.save()` from GUI |
| `The tab in front is not a 3D view` | Start page/TechDraw in front | close Start, `setActiveSubWindow` (Step 2) |
| screenshot is the Start page or blank | same, plus no `updateGui()` before capture | Step 2, then `saveImage` |
| `execute_code_headless`: `freecadcmd not found: install FreeCAD, or pass --freecadcmd to freecad-mcp` | the `uvx` server has no FreeCAD path | do not use it here, run `execute_code`, or call `<FreeCAD install>\bin\freecadcmd.exe` from PowerShell |
| any `AttributeError: module 'FreeCADGui' has no attribute …`, `isModified`, `Support` | 1.1.4 API-name traps | symptom table in `../SKILL.md` §8 |
| `'list' object has no attribute 'get'` | `getObjectsInfo()` returns a **list** of dicts | iterate it |
| `AttributeError: … no attribute 'ShapeColor'` | object is an `App::Part` / group | skip objects without `ShapeColor`, use `getattr` |
| tree populated, 3D view empty, every piece `Visibility=True` | the owning `App::Part` is hidden — it hides all its children | set the container visible (Step 5) |
| one or two bodies never enter the scene, `fitAll` ignores them | `DisplayModeBody == "Through"` on bodies built outside the GUI | `"Tip"` on every Body (Step 6) |
| the file reopens blank but the live session was fine | camera saved from an empty scene: `height`≈4 mm, near/far a 0.5 mm slab | make visible → `viewIsometric` + `fitAll` → save |
| `GeoFeatureGroup` / `shape is invalid` after a body rebuild | see `../SKILL.md` §8 and `api-cookbook.md` § cloning | |
| screenshot shows geometry but the user sees nothing on reopen | saved headless / stale `GuiDocument.xml` | Step 7 |

## References (this workflow)

- `mcp-tool-surface.md` — all 17 tools, exact arguments, screenshot budget.
- `mcp-visible-end-state.md` — the `GuiDocument.xml` story, camera, colours,
  container scope, and the full acceptance test.
- `api-traps.md` — FreeCAD 1.1.4 Python traps (VarSet labels, mirroring,
  copyObject, names, STL export) with the one-line rule for each.
- `../scripts/` — `show_parts.py` (makes a document visible **and** proves it with
  the camera gate), `verify_drawn.py` (optional pixel attribution),
  `patch_gui_camera.py` (repair the saved camera of a file you must not re-save).

Everything here is project-independent: the scripts take object names and paths
through `CONFIG`, and no example refers to a particular model, folder or language.
