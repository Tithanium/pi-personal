# End state: what "the parts are visible" actually means

FreeCAD 1.1.4 + addon FreeCADMCP 0.1.28. Everything below was measured on this box; the
numbers are expectations, not inputs.

> **Read this first.** A document can pass *every* flag-based check — every piece
> `Visibility=True`, every shape valid, every volume right — and still open as an **empty
> 3D view**. Three independent causes were found, and all three are flag-invisible:
> a hidden `App::Part` container, `DisplayModeBody="Through"` on a body built outside the
> GUI, and a camera saved from an empty scene. Only a screenshot (or the camera gate in
> `scripts/show_parts.py`) sees them.

## 1. Where the visible state lives

| zip entry | holds |
|---|---|
| `Document.xml` | objects, properties, expressions, geometry blobs |
| `GuiDocument.xml` | one `<ViewProvider>` per object (`Visibility`, `ShapeColor`, `DisplayMode`, `DisplayModeBody`, tree state) plus one `<Camera settings="Inventor V2.1 …">` block |

`freecadcmd` writes **only** `Document.xml` → the file reopens with default view providers
(typically everything hidden). The deliverable is therefore saved **from the GUI process**,
i.e. from an `execute_code` call (`doc.saveAs(<fresh path>)`; `doc.save()` fails with a
misleading "read-only" when the GUI holds the file).

Check any deliverable offline:

```powershell
python -c "import zipfile,re,sys; z=zipfile.ZipFile(sys.argv[1]); x=z.read('Document.xml').decode('utf8','replace'); g=z.read('GuiDocument.xml').decode('utf8','replace'); print('expr', x.count('<Expression '), '| gui', 'GuiDocument.xml' in z.namelist(), '| vis', len(re.findall(r'name=\"Visibility\"[^>]*>\s*<Bool value=\"true\"', g)))" .\file.FCStd
```

`0` expressions with `176 <ExpressionEngine>` elements = the equations were wiped by a GUI
save that followed a failed `doc.save()` — that file must not ship (see api-traps.md §1).

## 2. Cause A — a hidden `App::Part` hides all its children

An `App::Part` is **not** a decorative group: with `Visibility=False` it suppresses every
child, no matter what the children's own `Visibility` says. Measured: 7 bodies at
`Visibility=True` inside a hidden container produced a completely empty view (and
`fitAll()` did nothing, because the scene really was empty); flipping only the container to
`True` drew all of them.

Consequences:

- the container must be **visible** (`DisplayMode="Group"` then draws the children
  individually, once — it does not double-draw them);
- a check that only reads the children's `Visibility` proves **nothing**;
- construction groups (halves, mirrors, raw fuses) stay hidden, and that is fine: they are
  not children of the container.

## 3. Cause B — `DisplayModeBody="Through"` renders nothing for a headless-built body

Measured on the same file: `Corps_seringue` (5 solids) and `Cardan` drew with
`DisplayModeBody="Through"`, while `Machoires` (20 solids) and `Lame_flexion` (1 solid,
0.1 mm thick) drew **nothing** although valid, visible and non-empty. Setting
`DisplayModeBody="Tip"` on those two made them appear immediately (all 20 jaw plates).

Rule: **set `DisplayModeBody="Tip"` on every `PartDesign::Body` of the keep-set**, not only
on the body built from a `PartDesign::FeatureBase`. `Tip` shows the tip feature's shape,
which for a finished body *is* the whole piece, so nothing is lost. Objects without that
property (`Part::Mirroring`, `Part::Feature`) are simply skipped.

The earlier "fix" for this symptom — a `Part::Compound` display proxy per piece — was a
misdiagnosis of causes A and B. Do not build proxies.

## 4. Cause C — a camera saved from an empty scene

`fitAll()` computes the camera from the objects **actually in the scene**. Run it while the
view is empty and it changes nothing; save that state and the file carries a camera like

```
position 144.33762 -144.33766 140.3376
nearDistance 247.44295      farDistance 247.93832     <- 0.5 mm slab at 247 mm
height 4.1421356                                       <- 4 mm "visible height"
```

which reopens as a blank view. Conversely a camera saved while zoomed into a detail
(`height 87` for a 170 mm model) reopens clipped.

Order matters: **make things visible → `viewIsometric()` → `fitAll()` → save**. And check:

- `height` ≈ the bounding-sphere diameter, i.e. the diagonal of the union bbox of the kept
  pieces (ratio 0.85–1.8 is healthy; extra visible helper geometry inflates it);
- `farDistance - nearDistance` must not be a sliver (< 5 % of the diagonal). A degenerate
  span is the *signature of an empty scene*, even when `height` looks right.

`scripts/show_parts.py` implements exactly that (`camera_gate()`) and prints
`CAMERA-OK`/`CAMERA-BAD` plus `SHOW-OK n` / `SHOW-FAIL`.

To repair a document you must not re-save (a big reference file), rewrite **only** the camera
attribute: `scripts/patch_gui_camera.py <file.FCStd> <camera.txt>` (FreeCAD closed).

## 5. Colours and container conventions

- one `App::Part` per deliverable, pieces as its children, container visible;
- one distinct colour per piece, mirrored copies in a lighter shade:

  | role | base | mirrored copy |
  |---|---|---|
  | body/stator | `0.72, 0.74, 0.78` | `0.82, 0.84, 0.87` |
  | moving part | `0.22, 0.50, 0.82` | `0.40, 0.66, 0.92` |
  | insert/cardan | `0.92, 0.55, 0.13` | `1.00, 0.72, 0.38` |
  | flexure/wafer | `0.25, 0.70, 0.35` | `0.45, 0.82, 0.55` |
  | pattern plates | `0.85, 0.25, 0.30` | `0.95, 0.45, 0.50` |

- sketches, datums, features, VarSets and construction groups hidden.

## 6. Acceptance — in this order, cheapest and most decisive first

1. **In-session state** (`scripts/show_parts.py`, no save): every kept name visible,
   `DMB=Tip` on bodies, container visible, `CAMERA-OK`, `SHOW-OK`.
2. **On-disk audit**: `GuiDocument.xml` present, expression count unchanged, `>0` camera
   block, `<Expression` count equal to the build's.
3. **The file, not the session** — this is the step that was missing when a "verified"
   deliverable opened blank for the user:
   - close FreeCAD, then launch `"<FreeCAD>\bin\freecad.exe" "<file>"` (what a double-click
     does), wait ~40–70 s for a heavy file;
   - `mcp__windows_screenshot__Screenshot` and **look at the 3D area**;
   - only if the desktop is unavailable (disconnected RDP session): fall back to
     `mcp__freecad__get_view` *and* the camera gate, and say in the answer that pixels could
     not be checked.
4. `mcp__freecad__get_view` / the screenshot bundled in an `execute_code` result can come
   back **blank on a healthy view** — a blank image is a bug signal, never a tool
   limitation to dismiss. Cross-check with the desktop screenshot before concluding.
   `ActiveView.getObjectsInfo()` picking returned nothing even on the untouched reference
   file in one session: always run that control before trusting a zero-hit result.

## 7. Reproducing the end state

```python
CONFIG = {"doc": "MyDoc",
          "container": "Assembly",
          "keep": ["Base", "Cover", "Cover_mirror"],
          "colors": {"Base": [0.72, 0.74, 0.78], "Cover": [0.22, 0.50, 0.82]},
          "view": "Isometric",
          "save": True, "out": r"C:\tmp\gui_final.FCStd"}   # fresh path, then swap
exec(open(r"...\skills\freecad\scripts\show_parts.py", encoding="utf-8").read())
```

Then, with FreeCAD closed: strip the `HasExpansion`/`<Expand/>` pair if present, swap the
file into place, relaunch and re-check step 3 above.
