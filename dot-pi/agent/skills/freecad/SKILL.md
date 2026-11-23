---
name: freecad
description: Use FreeCAD from Python — read, build and edit .FCStd models with Part, PartDesign and Sketcher, run scripts headless with freecadcmd, drive the GUI with PySide and draw in the 3D view with Coin3D, install and version macros, and prove a change with geometry diffs, screenshots and negative controls. Also covers the freecad MCP server (mcp__freecad__*, deferred tools, RPC 127.0.0.1:9875) and its one real deliverable — a saved file whose parts are actually drawn when the user reopens it. Load for any FreeCAD modelling, macro, scripting or automation task, to debug FreeCAD Python errors, wrong parameters, an invisible model, or a 3D view that is empty after reopening.
license: MIT
metadata:
  box: Windows 11, FreeCAD 1.1.4 (rev 20260928), addon FreeCADMCP 0.1.28
  verified: 2026-11-08
---

# FreeCAD from Python — read, change, prove, show

One skill for FreeCAD, whatever the channel: the Python API, headless runs,
macros, the GUI scene graph, the MCP server, and how to prove that a change is
both correct and visible.

Two reflexes that save whole rounds:

1. **Read the model before touching it.** A `.FCStd` is a feature tree plus saved
   GUI state; the object you *think* drives a dimension is often not the one that
   does (§3).
2. **Never accept "it ran" as proof.** The deliverable is a change you can show: a
   `Shape` still valid, a parameter diff naming the feature, a screenshot a second
   pair of eyes agrees with — and for a GUI deliverable, a file that reopens with
   the parts drawn.

## 0. Start here — one probe, then act

```powershell
$fc = "C:\Users\connessn\AppData\Local\Programs\FreeCAD 1.1\bin"
$sk = "$HOME\.pi\agent\skills\freecad"

# 1. READ the model (terse summary: tally, containers, chains, datums, orphans)
& "$fc\freecadcmd.exe" "$sk\scripts\fc_probe.py" "<model>.FCStd" 2>&1 |
  Where-Object {$_ -notmatch '\((\d+) %\)|^Postprocessing|^Importing'}

# 2. PROVE a change (input-side signature per object, exit 1 = different)
& "$fc\freecadcmd.exe" "$sk\scripts\fc_diff.py" "<before>.FCStd" "<after>.FCStd"

# 3. SHOW it, or save it with the GUI state (auto_start_rpc is on this box)
Start-Process "$fc\freecad.exe"
```

Three rules that each cost whole rounds when ignored:

1. **`freecadcmd` swallows the traceback of an uncaught exception** and re-runs the
   script: the output block appears **twice** and the only diagnostic is one line,
   `Exception while processing file: <script> ['X' object has no attribute 'y']`.
   Wrap the entry point in `try/except` + `traceback.print_exc(file=sys.stdout)`
   (`fc_probe.py` does, §5 rule 6).
2. **Never pass an output path in a `key=value` token** (`json=C:\x.json`): after
   the script ends, FreeCAD's importer opens that token as a document and prints an
   `OSError Errno 22` traceback. Use `json=1`, an env var, or a bare key (§5 rule 7).
3. **Every headless load prints ~100 `(N %)` progress lines** — filter them
   (`Where-Object {$_ -notmatch '\((\d+) %\)|^Postprocessing|^Importing'}`) or the
   transcript is mostly noise. A path-looking argument is *also* opened by FreeCAD
   after the script: harmless for the same `.FCStd` your script already opened
   (measured: 13.9 s either way, one import block), but a `.json`/`.step` token is
   handed to *its* importer and raises.

## Where to look

| the task | read |
|---|---|
| through `mcp__freecad__*`, or "the tree is full but the 3D view is empty" | `references/mcp-workflow.md` |
| MCP tool names, arguments, screenshot budget | `references/mcp-tool-surface.md` |
| `GuiDocument.xml`, camera, colours, container scope, acceptance test | `references/mcp-visible-end-state.md` |
| snippets: primitives, PartDesign chain, sketches, expressions, patterns, mirroring, export | `references/api-cookbook.md` |
| 1.1.4 Python traps, one line each | `references/api-traps.md` |
| `freecadcmd`, macro install and versioning, patching scripts safely | `references/headless-and-macros.md` |
| drawing in the 3D view, camera framing, screenshots, Coin3D/PySide traps | `references/gui-3d-drawing.md` |
| structural cleanup: delete a duplicate datum, re-point its sketches, regroup the Model tree (geometry must not move) | `references/tree-refactor.md` |
| designing the check itself: judges, image evidence, negative controls | `references/verification.md` |

---

## 1. Pick the channel before writing a line

| channel | what works | what does not | use it for |
|---|---|---|---|
| **MCP `execute_code`** (`mcp__freecad__*`, GUI thread) | everything: `FreeCADGui`, `ViewObject`, `saveImage`, recompute | 90 s per call; tools are **deferred** — `tool_search("freecad …")` first | anything visual, and a save the user will reopen (§`references/mcp-workflow.md`) |
| **GUI process, script pushed in** (FreeCAD's Python console, an `rpc.py` bridge) | same as above | blocks the UI | GUI checks you launch from a shell |
| **`freecadcmd.exe` headless** | `FreeCAD`, `Part`, `PartDesign`, `Sketcher`, `Mesh`, math | no `FreeCADGui` (a stub with missing attributes), no screenshots, no camera | bulk reads, diffs, builds, regression checks |
| **`.FCMacro` file** (Macro → Macros… → Execute) | the user's own workflow, panels, dialogs | must never `save()` behind the user's back | what you hand over to a human |

```powershell
$fc="C:\Users\connessn\AppData\Local\Programs\FreeCAD 1.1\bin"
& "$fc\freecadcmd.exe" --version      # FreeCAD 1.1.4 Revision 20260928 (Git shallow)
& "$fc\freecadcmd.exe" myscript.py    # headless run (see §5 for its argv traps)
Start-Process "$fc\freecad.exe"       # GUI; bring it up before any GUI script
```

## 2. Read the model first — `scripts/fc_probe.py`

```powershell
& "$fc\freecadcmd.exe" "$sk\scripts\fc_probe.py" "C:\path\model.FCStd"     # summary
& "$fc\freecadcmd.exe" "$sk\scripts\fc_probe.py" "<m>.FCStd" "detail=full" "section=bodies,datums"
```

Read-only, never saves. One call answers, in this order:

| section | answers |
|---|---|
| header | FreeCAD version, document, object count, `expressions: N on M object(s)` |
| `tally` | the real `TypeId` histogram — the fastest way to learn what the model is made of (`Part::DatumPlane` 16, `App::Plane` 21 = 7 Origins × 3, `PartDesign::Pocket` 27, …). Never guess a type name, read it here |
| `roots` | every container and its **Model-tree order** (`App::Part`, `PartDesign::Body`, `DocumentObjectGroup`) plus `tip=` |
| `bodies` | per Body: `tip`, the feature chain in **creation** order (walked `Tip → BaseFeature`), and each feature's real inputs (`Profile=Sketch035:Edge3`, `AttachmentSupport=…`) |
| `datums` | every datum plane/point/line: global placement, support, `MapMode`, and **who uses it** — `NOTHING -- orphan datum` is a finding |
| `expressions` | `object.property = expression` — edit these, not the value they drive |
| `anomalies` | non-`Up-to-date` states, orphans, and Bodies whose `Group` order disagrees with the feature order (`tree is tangled`) |
| `shapes` (`detail=full`) | volume / area / solids per object |

`detail=full` adds modelling properties and every sketch's geometry + constraints;
`json=1` writes the same report as JSON (`%TEMP%\<model>.probe.json`) to diff
against a later run. `section=` narrows the output, `limit=` raises a list cap.

Four things to read before editing:

- **feature order** — feature *N* edits the result of *N-1*;
- **`Profile=`** — the sketch supplies the profile, the feature the depth/diameter (§3);
- **`expressions: N`** — a `VarSet`-driven model must be edited **there**, or the
  expression overwrites your value on the next recompute;
- **`valid` / `solids`** — repair before measuring; `solids > 1` after an operation
  that should merge means the boolean failed silently.

```python
doc.recompute()                                  # until nothing is Touched
assert all(not o.State for o in doc.Objects), [(o.Name, list(o.State)) for o in doc.Objects]
shape = doc.getObject("Body").Tip.Shape          # the *result*, not the body's cache
assert shape.isValid() and len(shape.Solids) == 1
print(shape.Volume, shape.BoundBox)              # mm, mm^3
```

## 3. Which parameter actually drives a feature

Editing the sketch when the feature owns the value (or the reverse) produces a
rebuild with **no visible change** — the most common "the edit did nothing".

| feature | authoritative | what the sketch supplies |
|---|---|---|
| `PartDesign::Pad` | `Length`, `Length2`, `Type` | the profile only |
| `PartDesign::Pocket` | `Length`, `Type` (`ThroughAll`), `Reversed` | the profile only |
| `PartDesign::Hole` | `Diameter`, `Depth`, `Threaded`/`ThreadDiameter` | hole **centres** only — sketch radii are ignored |
| `PartDesign::Revolution` / `Groove` | `Angle`, `ReferenceAxis`, `Midplane` | the profile |
| `PartDesign::Fillet` / `Chamfer` | `Radius` / `Size`, `Type` | — (operates on `Base` edges) |
| `PartDesign::Mirrored` | `MirrorPlane`, `Originals` | — (see the mirroring trap, §8) |
| `PartDesign::LinearPattern` / `PolarPattern` | `Occurrences`, `Length` (**not** the `Spacing` list) | — |
| sketch-only shape | `Sketch.Geometry` elements | geometry **is** the parameter |
| expression-driven | the `VarSet` value, or `setExpression` | — |

```python
# a sketch whose single unconstrained circle IS the dimension
sketch = doc.getObject("SketchBoss")
sketch.delGeometry(0)
sketch.addGeometry(Part.Circle(App.Vector(0, 0, 0), App.Vector(0, 0, 1), 20.0), False)
sketch.solve(); doc.recompute()      # volume delta should be pi*(r2^2-r1^2)*depth

# a sketch that only carries hole centres -- change the FEATURE
hole = doc.getObject("Hole")
hole.Diameter = "8.0 mm"             # also moves ThreadDiameter: 2 deltas, 1 feature
doc.recompute()
```

**A profile whose geometry is `Equal`-linked to external geometry is a copy, not an
owner.** Check `c.Second < 0` in the sketch's constraints first: writing the radius
is silently undone by the solver; a driving `Sketcher.Constraint("Diameter", 0, 5.0)`
is what holds. And remember that **face references are indices**: an edit that
changes the face *count* re-points every downstream reference (measured: shrinking
a `Equal`-linked pocket profile from Ø26.5 to Ø5 took the feature from 9 to 11
faces, left a ledge, made a gusset sketch `Invalid` and moved
`Mirrored.MirrorPlane` onto the ledge). The single-source-of-truth diameter was the
bore sketch's `Diameter`, and changing that one value rebuilt everything
`Up-to-date` with 0 reference drift.

`obj.Name` is **read-only** in 1.1.4 and there is no `Document.renameObject()`;
name objects at creation. Lengths are mm, volumes mm³, `FreeCAD.Rotation(axis, deg)`
takes degrees.

## 4. Change safely

- **Back up first**: `Copy-Item model.FCStd model.bak_<date>` (or a zip of the
  folder). A failed PartDesign rebuild is not always recoverable.
- **Experiment on byte-identical copies** (`shutil.copyfile` / `Copy-Item`), *not* a
  headless `openDocument()` + `save()`: a headless save **drops
  `GuiDocument.xml`**, so the copy reopens with everything invisible and a camera at
  ~4 mm — a blank screenshot, no exception.
- **Saving**: from the GUI use `doc.saveAs(<fresh path>)` and swap the file in with
  FreeCAD closed. `doc.save()` on a file the GUI holds fails with a misleading
  "marked as read-only", and a save attempted *after* a failed save has been seen to
  write an empty `ExpressionEngine` (every equation gone).
- **Audit any file you hand over** — equations and GUI state are what get lost:

```powershell
python -c "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); n=z.namelist(); x=z.read('Document.xml').decode('utf8','replace'); print('gui', 'GuiDocument.xml' in n, '| entries', len(n), '| expr', x.count('<Expression '))" model.FCStd
```

`expr 0` on a model that had equations = do not ship it. Full story and the
acceptance test: `references/mcp-visible-end-state.md`.

- A modifier's `save()` leaves a `<name>.<timestamp>.FCBak` next to the target;
  hash/manifest checks must ignore `*.FCBak`, not flag it.
- **Regrouping an existing tree** (delete a duplicate datum plane, re-point its
  sketches, reorder the Model tree) is a *different* job with its own judge —
  geometry must stay identical while the tree changes. Measured recipes:
  `references/tree-refactor.md`.
- **Performance**: one body with ~40 chained features re-booleans the whole history
  (measured 12.5 s full / ~12 s per edit); one body per physical piece gave 5.2 s
  full and 0.09–0.8 s per edit with a 0.000 mm³ symmetric difference.

## 5. Headless `freecadcmd` — the traps

1. **`sys.argv[1]` is *your script*.** Real arguments start at `sys.argv[2]`.
2. **Any `--xxx` token is eaten by FreeCAD's CLI** (it prints its usage and runs
   nothing). Pass options as `key=value` bare tokens.
3. **`__name__` is the module basename**, never `"__main__"` — an
   `if __name__ == "__main__":` guard silently disables the script.
4. **stdout is lost at exit unless flushed** (`sys.stdout.flush()`), and a
   path-looking argument is opened by FreeCAD only *after* the script starts, so
   open the document yourself and never trust `ActiveDocument` at import time.

6. **An uncaught exception is INVISIBLE and runs the script twice.** Measured: a
   script that raises prints its whole output **two times**, then one line
   `Exception while processing file: <script> ['NoneType' object has no attribute
   'Name']` — *no traceback, no line number*. FreeCAD first imports the file, the
   exception aborts that import, then it runs the file as a macro, which raises
   again. So: a doubled output block is the signature of a crash, not of a
   double `main()`. Wrap the entry point:

   ```python
   try:
       main()
   except SystemExit:
       raise
   except Exception:
       traceback.print_exc(file=sys.stdout)     # stdout survives, stderr does not
       sys.stdout.flush()
       sys.exit(3)
   ```

7. **A `key=value` token whose VALUE looks like a file is imported anyway.**
   `json=C:\Users\…\probe.json` passes the token to FreeCAD's importer after the
   script (extension `.json` → the Fem YAML/JSON mesh importer):
   `OSError: [Errno 22] Invalid argument: 'json=C:/…/probe.json'` plus an
   `Exception while processing file:` line. Any token containing `\` or `:` is
   treated as a document too — which is how a re-run pays ~6 s and ~100 `(N %)`
   progress lines for opening the model a second time. RULE: flags carry no path
   (`json=1`, `section=datums`), and the path travels in an environment variable
   (`FC_MODEL=`).

   Capture a run without the progress spam:

   ```powershell
   $env:FC_MODEL = "C:\path\model.FCStd"
   & "$fc\freecadcmd.exe" "$sk\scripts\fc_probe.py" detail=summary 2>&1 |
     Where-Object {$_ -notmatch '\((\d+) %\)|^Postprocessing|^Importing'}
   ```

A headless script that `sys.exit(1)`s on a failed assertion is the cheapest
regression harness. Patching script source from PowerShell has its own three traps
(heredocs, `python -c` quoting, `.Replace()` quoting) — see
`references/headless-and-macros.md`.

## 6. GUI and macros — the two facts that block people

- **PySide + Coin3D run only inside the GUI process.** `QApplication.instance()`
  already exists (never create a second one), `FreeCADGui.getMainWindow` does not
  exist under `freecadcmd` (guard with `hasattr`), and
  `FreeCADGui.updateGui()` is what makes a camera/view/label change visible before
  you grab a screenshot. Drawing, framing and the Coin3D attribute traps:
  `references/gui-3d-drawing.md`.
- **Macros live in `FreeCAD.getUserMacroDir(True)` = `%APPDATA%\FreeCAD\v1-1\Macro`**
  — the legacy `Roaming\FreeCAD\Macro` folder and subfolders are **not** scanned, so
  the `.FCMacro` sits at that root and its library in a sibling subfolder; an
  upgrade creates a new `vX-Y`, so the macro must self-locate. Layout, resolver
  order and git+tag versioning: `references/headless-and-macros.md`.

## 7. Prove it — four rungs, cheapest first

1. **Geometry invariants** (§2): recompute clean, `isValid()`, solid count, volume
   delta matching the intended change (`pi*(r2²-r1²)*depth`, `w*h*Δdepth`).
2. **Parameter diff** — `scripts/fc_diff.py` compares two `.FCStd` by an *input-side
   signature* per object (modelling properties, sketch constraints and geometry
   numbers, attachment offsets; `Shape`/`Volume`/`Area`/`BoundBox` deliberately
   excluded). Exit 0 = identical, 1 = different, prints
   `changed objects == ['Pocket_Square']`. Use it as the judge of "modify feature N":
   assert `changed == [expected]` — remembering that the **sketch** can be the
   changed object, and one edit can emit several deltas on the *same* object.
3. **Screenshots** with the change visible, plus a second angle for anything buried.
   A blank image is *unproven*, not proof, and the authority is a desktop grab of the
   file reopened by `freecad.exe`.
4. **A negative control**: run the check against the unmodified copy (or a
   deliberately broken artifact) and watch it fail with the expected message. A check
   that has never failed is not evidence.

The discipline behind those rungs — why assertion counts are not quality, why a
self-written index is not evidence, why an image-only review by someone else is the
gate that finds defects, and how to keep a GUI harness honest — is in
`references/verification.md`.

## 8. Symptom → cause

| symptom | cause | fix |
|---|---|---|
| `AttributeError: module 'FreeCADGui' has no attribute 'Open'` | opening is App-side | `FreeCAD.openDocument(path)` |
| `AttributeError: module 'FreeCAD' has no attribute 'units'` | the unit module is `freecad.Units` | `FreeCAD.Units.Quantity("5.0 mm")` |
| `AttributeError: 'PartDesign.Body' object has no attribute 'Model'` | 1.1.4 exposes no `Model` | `body.Group` + `body.Tip` |
| `AttributeError: 'App.Part' object has no attribute 'Shape'` | an `App::Part` is a container | fuse its `Group` into a `Part.Compound` |
| `QMainWindow has no attribute 'activeSubWindow'` | getter name | `mw.getActiveSubWindow()`; `setActiveSubWindow(sub)` works |
| `TypeError: 'Base.BoundBox' object is not iterable` | it is a struct | `bb.XMin/YMin/ZMin/XMax/…` or `bb.XLength/YLength/ZLength` |
| `body.Tip.Name` differs from the file, `doc.isSaved()` still `True` | a long-lived GUI session kept an intermediate tip | trust the file: reload before believing a live `Tip` |
| `'App.Document' object has no attribute 'isModified'` | API name | `doc.isSaved()` (1.1.4 has neither `isModified` nor `Modified`) |
| `'Sketcher.SketchObject' object has no attribute 'Support'` | API name | `sketch.AttachmentSupport = [(obj, "Face5")]`, then `MapMode` |
| `AttributeError: … 'ShapeColor'` / `'Diffuse'` | the object is an `App::Part`/group, or the material API differs | `getattr`/`hasattr`; groups have no `Shape` |
| `'PartDesign::Plane'` face taken as a base shape | datum geometry is infinite | skip datum types when deriving a base shape |
| `RuntimeError: Object can only be in a single GeoFeatureGroup` | reparenting a live feature | `old.removeObject(f)` before `new.addObject(f)` |
| `RuntimeError: shape is invalid` after a rebuild | the chain is broken, not one property | rebuild the body, don't patch it (`references/api-cookbook.md` § cloning) |
| `ValueError: Null shape` from a boolean | one operand is null | check `isNull()` on both before fusing/cutting |
| `NameError: Unknown document 'x'` | `getDocument` **raises**, and a re-open gets a `_`-suffixed name | resolve the document by `FileName` (`references/headless-and-macros.md`) |
| `AttributeError: module '__FreeCADConsole__' has no attribute 'AddObserver'` / `GetLog` | the console cannot be hooked in 1.1.4 | `print()` (captured by the bridge), or read the Report-view `QTextEdit` |
| `ValueError: Not able to add external shape element Edge2` | an edge lying on the sketch plane cannot be projected | add by element name with `addExternal`, verify by comparing geometry (`references/api-cookbook.md`) |
| `SoSeparator` has no `count` / `len()` / `width` | Coin nodes are not Python containers | `getNumChildren()` + `getChild(i)`; `SoChildList.getChildren().getLength()` |
| `TypeError: can only concatenate str (not "SbName") to str` | Coin returns `SbName` | `str(name.getValue())` or `"%s" % name` |
| `RuntimeError: Internal C++ object (QMainWindow) already deleted` | a cached window handle outlived the window | call `FreeCADGui.getMainWindow()` at each use |
| `OSError: Unable to save … read-only` / `WinError 5` on a file swap | the GUI holds the file open | close the document, `saveAs` a fresh path, swap with FreeCAD closed |
| a source patch silently changes nothing | the anchor text was not there any more | `assert old in s` in a small `.py` patch script, then `py_compile` |
| edit applied, nothing changed | wrong authority (§3) or an expression overwrote it | probe `expressions`, edit the `VarSet` |
| `PartDesign::Mirrored` gives a null shape | from Python it mirrors `Originals` **tools**, not the result | mirror a finished shape with `Part::Mirroring` (`Source`, `Base`, `Normal`) |
| two copies of a file compare equal | one document open at a time: the second `openDocument` on a same-named model can hand back the first | close before opening the next (fc_diff does) |
| `PartDesign::Body` is `Visibility=True` but nothing is drawn | in 1.1.4 the body's display follows its TIP feature's own `ViewObject.Visibility`: measured, the view stayed blank with `Body.Visibility=True` until `Tip.ViewObject.Visibility=True` | show the tip feature too - every visible body of a 178-object reference document had its tip visible |
| `PartDesign::Revolution: Link(s) to object(s) 'Body' go out of the allowed scope` printed once when a file loads | a feature's `BaseFeature` points at another Body - the only parametric way to keep a chain alive after extracting its first feature into its own body | benign (measured): tree error-free, all objects `Up-to-date`, tip volume unchanged to 1e-9; keep the link, do not 'repair' it |
| `Part.export([obj], "x.stl")` writes nothing | wrong exporter | `Mesh.export([obj], "x.stl")` (accepts `App::Part` too) |
| `freecadcmd` prints its usage instead of running | a `--xxx` argument was eaten by FreeCAD | pass `key=value` |
| script prints nothing | stdout not flushed at exit | `sys.stdout.flush()` |
| MCP: `Error executing tool …` / `WinError 10061` | the RPC server on 9875 is not running | start it in the GUI, *MCP Addon* → Start RPC Server |
| MCP: tree full, 3D view empty, parts `Visibility=True` | the owning `App::Part` is hidden, or `DisplayModeBody="Through"` | `references/mcp-workflow.md` §5–6 |
| output block printed TWICE + `Exception while processing file: <script> […]`, no traceback | uncaught exception: FreeCAD imports then re-runs the file (§5 rule 6) | wrap `main()` in `try/except` + `traceback.print_exc(file=sys.stdout)` |
| `Exception while processing file: json=C:/…json` / `OSError Errno 22` | a `key=value` token whose value is a path is opened by FreeCAD's importer (§5 rule 7) | `json=1`, `section=…`, path in `FC_MODEL` |
| `'Base.Vector' object has no attribute 'Name'` while walking a Body | `Base` is per-type (`Base.Vector` on Revolution/Groove/Helix) — walking it steps into a vector | walk `BaseFeature` only (`fc_probe.history`); stop on anything without `.Name`/`.TypeId` |
| `freecad.exe --help` prints nothing (and `Start-Process -RedirectStandardOutput` too) | the GUI binary has no console; its options are not printed | read `freecadcmd --help`; for the GUI just `Start-Process` and poll port 9875 |
| a datum section comes out empty while the tree is full of planes | wrong `TypeId` guess (`Part::Datum` ≠ `Part::DatumPlane`; Body Origin planes are `App::Plane`) | run the probe's `tally` and filter on the real names |
| the tree does not read in build order: a `Part::Mirroring` copy is displayed ABOVE its own Body | `Part::Mirroring` / `Part::MultiFuse` claim their `Source`(s) in the tree, and a container's tree order follows its `Group`, never `Document.xml` order | reorder `App::Part.Group` / `Body.Group` (the only lever), then reload the GUI and read the tree back item by item — `Group` equality alone does not prove the display order |
| `App::DocumentObjectGroup` nested in an `App::Part`: `Link(s) to object(s) '…' go out of the allowed scope … reside within 'N/A'` on every recompute | the group's members leave the GeoFeatureGroup scope, so they stop following the Part's placement | move the members into the `App::Part` itself (`grp.Group = []` then `part.addObject`), set `part.Group` explicitly (`addObject(group)` also appends its members), delete the emptied group |
| two byte-identical files show a shape difference of ~1e-5 mm³ | replaying a PartDesign chain containing `SubtractiveHelix` is not bit stable (measured 8.3e-4 mm³ on a 27 348 mm³ body) | replay the SAME file twice as a negative control and judge every object against its own replay noise, not against absolute 1e-6 |
| a GIF/MP4 sweep of a build shows each early step as a speck lost in a frame sized for the finished part | the camera was framed once, on the complete part; `view.fitAll()` cannot fix it because it also frames the `App::Part`/`PartDesign::Body` shapes, i.e. the whole part again | frame every step yourself: project the DRAWN shapes' bounding boxes on `getViewDirection()`/`getUpDirection()` and set `cam.position` + `cam.height` (on 1.1.4 the camera basis reproduces those world vectors exactly, so no Y-up correction is needed) |
| Pillow stores fewer frames than you passed it: `GIF holds 64 frames, expected 66` | PIL merges consecutive pixel-identical images (typical once burnt-in captions are removed) | merge them explicitly, add the dropped frame's delay to the frame that replaces it, and compare the stored count with the merged count |
| a second document appears with the trailing number bumped (`_xV5` → `_xV6`), same `FileName` | FreeCAD derives a document name from the file and dedupes by incrementing the trailing digits — two `openDocument` calls on one file (e.g. session restore + command line) give two documents bound to one path | check `FreeCAD.listDocuments()` before trusting `ActiveDocument`; close the duplicate — either one can save over the other |


## 9. What ships with this skill

| path | use it when |
|---|---|
| `scripts/fc_probe.py` | before any edit, and to answer "what is in this model": summary by default, `detail=full` for properties/sketches, `section=` to narrow, `json=1` for a machine-readable report |
| `scripts/fc_diff.py` | after an edit, to prove which object changed |
| `scripts/show_parts.py` | MCP/GUI: hide the rest, colour, frame, and print the camera gate that says whether the scene is really drawn |
| `scripts/verify_drawn.py` | optional pixel attribution (one piece at a time) — read its two hard limits first |
| `scripts/patch_gui_camera.py` | repair the saved camera of a file you must not re-save |
| `scripts/selftest_cookbook.py` | after a FreeCAD upgrade — re-checks every API claim in `references/api-cookbook.md` against closed-form numbers (26 assertions) |
| `scripts/audit_session_errors.py` | after a project round — mines the recorded session failures and reports any recurring failure family that has no rule in this skill |
| `scripts/audit_negative_control.py` | before trusting the audit: it deletes the added rules from a temp copy and requires the audit to report them as gaps |

All scripts are read-only unless they say otherwise, print a `usage:` line when
misused, and exit non-zero on failure. Verified on this box (1.1.4): `fc_probe.py`
on a 24-object PartDesign model, a 12-feature zoo, and the 178-object / 6-Body /
16-datum `02_seringue_cardanV3.FCStd` (summary 12.7 k chars, 20-type tally, all 6 chains
complete, one orphan datum + one orphan sketch found, `json=1` 167 kB); `fc_diff.py` IDENTICAL on the
same file twice, `['Pocket_Square']` for a pocket depth edit, `['SketchBoss']` for a
sketch radius edit; `selftest_cookbook.py` 26 checks, 0 failed (the 7 new ones pin the
`Base::Vector` Body-walk trap that broke `fc_probe.py`).

`audit_session_errors.py` over the 12 recorded pi sessions: 118 failing tool
results, 16 failure families, **0 families with >= 3 occurrences left without a
rule** (RESULT: PASS). Its negative control, which deletes five of those rules from
a temp copy, reports exactly those five families and exits 1 — so the audit can
fail and the green result means something.
