# FreeCAD 1.1.4 + MCP Python API traps

Every rule below was hit and re-verified on this box with FreeCAD 1.1.4 (revision
20260928). Format: symptom -> rule, so each one is usable without the model that
produced it.

## Modelling

1. **VarSet label ↔ equations.** Equations resolve the object identifier through the
   VarSet **Label**. Relabelling a referenced VarSet silently breaks every equation
   (`Property '<Name>' not found in …`, object goes `Invalid`). → never relabel a
   VarSet that equations reference; if you must, rewrite all equations in one pass.
2. **`PartDesign::Mirrored` from Python** mirrors the *tools* listed in `Originals`,
   not the resulting shape; with an empty `Originals` (what the GUI means) it gives
   a **null shape**; listing every feature re-cuts the finished shape. → mirror a
   finished shape with `Part::Mirroring` (`Source`, `Base`, `Normal`).
3. **`Document.copyObject(obj, False)`** keeps geometry, constraints, equations and
   even the internal name, but **drops `AttachmentSupport`** and leaves
   `ExternalGeometry` pointing at element names of the *source* document → the copy
   reports `Invalid`. `ExternalGeo` always holds 2 permanent entries (sketch axes):
   delete inherited ones with `delExternal(0)` while `len(ExternalGeo) > 2`, then
   re-create them with `addExternal(objName, "Edge1")`. Deleting them also drops the
   constraints that used them — re-adding with a negative `geoId` silently
   misplaces geometry (measured +310 mm³ error).
4. **Object names are immutable.** `obj.Name` is read-only and there is no
   `Document.renameObject()`. → choose the name at creation (`newObject`,
   `addObject`, or a copy into a document where the name is free); afterwards only
   `Label` changes.
5. **`PartDesign::Body` on a Part shape.** `body.BaseFeature = <Part::Feature or
   Part::MultiFuse>` works and further Pads/Pockets stack on it (a
   `PartDesign::FeatureBase` object appears). Verified: box ∪ its mirror minus a
   pocket = 1974.867 mm³. But see the rendering trap in `mcp-visible-end-state.md` §3.
6. **Construction geometry**: `sketch.setConstruction(i, True)` works;
   `sketch.toggleConstruction(i)` inside a loop silently did nothing.
7. **STL export**: `Part.export([obj], "x.stl")` writes nothing (`WinError 2`).
   → `Mesh.export([obj], "x.stl")`, which also accepts an `App::Part`.
8. **Feature-chain cost.** A single Body with 40 features in a linear chain
   re-booleans everything on each recompute (12.5 s full / ~12 s per edit on the
   reference part). Splitting into one Body per piece dropped it to 5.2 s full and
   **0.09–0.8 s per edit** (×90 to ×130), with identical geometry (0.000 mm³
   symmetric difference). → one Body per physical piece, each referencing only its
   own Origin, its own datum planes (equations on the VarSets) and its own sketches.
9. **Fragile references.** Cross-feature face/edge references
   (`Pad005 ← Pocket011.Face19`, `DatumPlane ← Pocket.Face11`) are the first things
   to break on a topology change; replace them with Origin-anchored planes driven
   by expressions.
10. **Units**: lengths mm, volume mm³, angles deg in `FreeCAD.Rotation(axis, deg)`.
11. **Renaming files vs objects**: renaming the `.FCStd` on disk is harmless (the
    tree keeps object names); renaming an *object* is not possible in 1.1.4 — the
    name is fixed at creation, so name objects with the final scheme up front.

12. **Datum object `TypeId`s are three different things**, and guessing one
    silently yields an empty list: a PartDesign datum plane is `Part::DatumPlane`
    (16 in the reference part), a Body's Origin planes/axes/points are `App::Plane`
    / `App::Line` / `App::Point` (7 Origins × 3 + 3 = 21/21/7), and `Part::Datum`
    matches **nothing**. `App::*` origin geometry cannot be deleted (it is the
    Body's `Origin`), so keep it out of any "redundant planes" candidate list. →
    never filter on a remembered type name; read the tally that `fc_probe.py`
    prints (`section=tally`).
13. **`PartDesign::Body.Group` is the Model-tree order and it is assignable.**
    Measured on the 178-object reference part: `body.Group = [ …same children,
    new order… ]` keeps the membership, the `Tip` and the `Origin`, writes **0**
    shape delta (volume/area/solids/bbox of all 166 shaped objects identical), the
    new order **persists through `save()` + reopen**, and no object goes `Invalid`.
    The feature history is defined by `BaseFeature` links, so this is a pure
    display/readability operation — it is exactly what "regroup the operations so
    the tree is logical" means in FreeCAD terms.
14. **Two datum planes with an identical `Placement` are NOT interchangeable when
    you re-point a sketch's `AttachmentSupport`.** Measured: re-pointing
    `Sketch037` (a mid-chain pocket) to the twin datum gave 0 delta, but
    re-pointing `Sketch011` — the sketch of the Body's **first** feature — re-solved
    the base profile and drifted the whole piece by 0.016 mm³ on 49 781.921 mm³
    (3·10⁻⁷ relative), inherited by every downstream feature. → judge a datum
    merge with a **tolerance** (~1·10⁻⁶ relative volume) and report the measured
    delta instead of asserting bit-identity; prefer re-pointing sketches that are
    not the base feature's profile.

## MCP / GUI-process Python

| symptom | rule |
|---|---|
| `AttributeError: module 'FreeCADGui' has no attribute 'Open'` / `openDocument` | opening is App-side: `FreeCAD.openDocument(path)` |
| `'App.Document' object has no attribute 'isModified'` | `doc.Modified` |
| `'Sketcher.SketchObject' object has no attribute 'Support'` | `sketch.AttachmentSupport = [(obj, "Face5")]`, then `sketch.MapMode = "FlatFace"` |
| `'Gui.ViewProviderDocumentObject' object has no attribute 'ShapeColor'` | colour properties exist per type: filter with `hasattr` / `getattr` |
| chain walk gets a `Base.Vector` then dies on `.Name`, or `hasattr(pf, "Tip")` itself raises | `Base` is per-type: `Base.Vector` on `PartDesign::Revolution`, absent on `Pocket`, the base shape elsewhere; and the C++ getters raise *through* `getattr(o, name, default)`. Walk a Body with `BaseFeature` only, guard with `try/except`, and never `hasattr` for `Tip` |
| `AttributeError: 'App.Part' object has no attribute 'Shape'` on `App::Part` | group objects have no `Shape`; read the children (or `part.Shape` only on newer builds) |
| `'list' object has no attribute 'get'` | `ActiveView.getObjectsInfo((x,y))` returns a **list** of dicts — iterate it |
| `RuntimeError: Object can only be in a single GeoFeatureGroup` | `old.removeObject(f)` **before** `new.addObject(f)` when moving features |
| `RuntimeError: shape is invalid` after re-parenting features | the chain is broken, not repairable in place: rebuild the Body |
| `AttributeError: 'App.Material' object has no attribute 'Diffuse'` | inspect `ViewObject.ShapeAppearance[0]` via `hasattr`, materials moved in 1.x |
| `AttributeError: 'SbRotation' object is not iterable` | camera getters return SWIG proxies: use `isinstance`/`tuple(x)` on the right attribute (`position`, `height`, `focalDistance` are scalars) |
| `_MyPart` instead of `MyPart` | the file was already open → the second load gets a `_` prefix. Resolve with `FreeCAD.getDocument(name)`; do not assume `ActiveDocument` |
| writes go to the wrong document | `FreeCAD.setActiveDocument(name)`, `FreeCAD.ActiveDocument = doc`, `FreeCADGui.ActiveDocument = FreeCADGui.getDocument(name)`, in that order |
| tool answers `Error executing tool …` / WinError 10061 | RPC server not started (MCP Addon → Start RPC Server) |
| `freecadcmd not found` from `execute_code_headless` | the `uvx` server has no FreeCAD path; use `execute_code`, or call `<FreeCAD install>\bin\freecadcmd.exe` by hand |

## Visibility on open — the three flag-invisible killers

Measured on FreeCAD 1.1.4 with a split assembly (7 bodies in an `App::Part`); all three
produce an empty or unusable 3D view while every `Visibility` reads `True`.

1. **A hidden `App::Part` hides all its children.** 7 bodies at `Visibility=True`
   inside a container at `Visibility=False` → empty view, and `fitAll()` does nothing
   (the scene really is empty). Flip the container to `True` and everything draws
   (`DisplayMode="Group"` draws the children once, no double geometry).
   Corollary: a check that reads only the children's flags proves nothing.
2. **`DisplayModeBody="Through"` renders nothing for a body built outside the GUI.**
   Two bodies (a 20-solid `LinearPattern` and a 0.1 mm wafer) were invisible while
   their neighbours drew fine at `Through`; `Tip` made them appear instantly. Set
   `Tip` on **every** `PartDesign::Body` of the keep-set (Tip = the tip feature's
   shape = the whole finished piece). `Part::Mirroring` has no such property and
   needs nothing. **Do not build `Part::Compound` display proxies** — that advice
   came from misdiagnosing these two causes.
3. **A camera saved from an empty scene reopens blank.** `fitAll()` with nothing in
   the scene leaves `height≈4 mm` and `near/far` a 0.5 mm slab at ~250 mm; the file
   then opens showing nothing. Order: make visible → `viewIsometric()` → `fitAll()` →
   save. Sanity test: `height` ≈ the diagonal of the union bbox of the pieces (ratio
   0.85–1.8) and `far−near` > 5 % of that diagonal; a degenerate span is the signature
   of an **empty** scene even when `height` looks right.

Verification rule that follows from this: the acceptance evidence is a **desktop
screenshot of the file opened at startup** (`freecad.exe <file>`), because the whole
class of failures above is invisible to flag queries and a `get_view`/bundled
screenshot can return blank on a healthy view. `scripts/show_parts.py` automates the
fix and the camera gate; `scripts/patch_gui_camera.py` repairs only the camera of a
file you must not re-save.

## Serialisation / GUI-save traps (measured on a full V2→V3 split, 2026-11-07)

1. **A GUI save after a FAILED `doc.save()` writes an EMPTY `ExpressionEngine`.** The
   in-memory document kept its 225 equations, the saved file had 0 (`<Expression` count in
   `Document.xml`) — every equation silently gone, geometry still right for the *current*
   parameter values, so nothing looks broken. → never save a document in the same session as
   a failed `doc.save()`; prefer `doc.saveAs(<fresh path>)` then swap the file with the GUI
   closed, and ALWAYS audit the archive afterwards:
   `zipfile.ZipFile(f).read("Document.xml").count("<Expression ")`.
2. **`PartDesign::LinearPattern`/`PolarPattern` in "Spacing" mode re-key their FloatLists by
   DOCUMENT ORDER.** `SpacingPattern`, `SpacingPattern1`, `SpacingPattern2` … are separate
   files in the archive, assigned per object in load order; a document whose object order
   differs from the reference restores them onto the wrong object. Measured: a 5×4 pattern
   came back with 3 columns (15 solids instead of 20) **in the GUI only** — `freecadcmd`
   restored it correctly, so the headless build report looked perfect. → set `Mode` and
   `Mode2` to `Extent` (spacing becomes `Length/(Occurrences-1)`, self-derived and
   immune), and verify the piece's solid count in a real GUI session.
3. **`App::Part.Shape` / `Mesh.export([part])` in the GUI do not union a piece together with
   its `Part::Mirroring`** when both are children of the same container: measured
   166 726 → 132 392 mm³ (30 of 36 solids) on a fresh open, while `freecadcmd` on the same
   file gives the full union. `Mesh.export([part])` inherits it and silently drops pieces.
   → export/measure the **list of the piece bodies**, never the `App::Part` container.
4. **`freecadcmd script.py arg` does pass `arg` to the script** (`sys.argv[2]`,
   measured repeatedly) — the trap is elsewhere: FreeCAD opens any *path-looking*
   token after the script (same `.FCStd` = no measurable cost; a foreign format =
   an importer traceback), and `--xxx` is eaten by FreeCAD's own CLI. Use
   `key=value` flags whose value is not a path, or an environment variable.
5. **`addExternal` refuses an edge that lies IN the sketch plane**
   (`ValueError: Not able to add external shape element`) even when `find_local_elem`
   selected it by geometry. Fall back to the reference's element-map name, then re-append
   the constraints that `delExternal` destroyed (FreeCAD drops them silently) and **remap
   the equations** whose index moved (`Constraints[16]` → `Constraints[17]`).

## Running the GUI / the RPC server without the menu

- `%APPDATA%\FreeCAD\freecad_mcp_settings.json` with `"auto_start_rpc": true` starts the
  RPC server at every GUI launch (`InitGui.py` timer) — no *MCP Addon* menu click needed.
  No file there = defaults = auto-start OFF.
- **A document opened as a command-line argument does not restore `GuiDocument.xml`** here
  (visibility/colours/camera all come back default) — and the reference file behaves the
  same, so it is the session, not the file. Open it with `App.openDocument(path)` **inside a
  running GUI** and the state is applied.
- On a session with **no attached desktop** (RDP disconnected) every capture is black:
  `get_view`, `saveImage("Framebuffer")`, `widget.grab()` and even a desktop screenshot — and
  `getObjectsInfo()` picking returns nothing, **including on the untouched reference file**.
  Diagnose with a control capture of the reference; then verify by API instead
  (`ViewObject.Visibility`, `ShapeColor`, `DisplayModeBody`, volumes) and say so.

## Backups and hygiene

- before any write: `Copy-Item <file>.FCStd <file>.FCStd.bak_<what_changed>`; the
  GUI also keeps a `.FCBak` on save;
- never modify a document the user called a reference; compare against it instead
  (volume, solids, bbox, boolean difference of shapes);
- a `freecadcmd` run on a file that is open in the GUI leaves the GUI copy stale:
  `mcp__freecad__reload_document` afterwards;
- close test documents (`FreeCAD.closeDocument(name)`) before the final screenshot —
  they stay in the tree and in the RPC document list.
