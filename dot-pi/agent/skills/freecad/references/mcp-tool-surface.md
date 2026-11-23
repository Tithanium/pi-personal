# freecad MCP tool surface (server 0.1.28, addon FreeCADMCP 0.1.28)

Server: `uvx freecad-mcp` → XML-RPC to `http://127.0.0.1:9875`, started from inside
FreeCAD (workbench *MCP Addon* → **Start RPC Server**). Check with `pi mcp list`:
`freecad: connected, 17 tools (deferred, global)`.

**Deferred** means the tools are not in the prompt: run
`tool_search("freecad create_object execute_code get_view")` first. Tool names use
the `mcp__freecad__<tool>` form.

| tool | arguments | use |
|---|---|---|
| `list_documents` | — | open documents; also the cheapest liveness probe |
| `get_rpc_status` | — | RPC + GUI-dispatch health, `version_check`, `stuck` op; does *not* need the GUI thread (answers during a hang) |
| `create_document` | `name` | new empty document |
| `create_object` | `doc_name, obj_type, obj_name, analysis_name=None, obj_properties=None, include_screenshot=True, view_name="Isometric"` | one object of a registered C++ type |
| `edit_object` | `doc_name, obj_name, obj_properties, include_screenshot=True, view_name` | change properties of an existing object |
| `delete_object` | `doc_name, obj_name, include_screenshot=True, view_name` | remove an object |
| `get_objects` | `doc_name, include_screenshot=True, view_name` | object list + screenshot |
| `get_object` | `doc_name, obj_name, include_screenshot=True, view_name` | one object's properties |
| `execute_code` | `code, include_screenshot=True, view_name="Isometric", timeout=None` | **the workhorse**: arbitrary Python on the GUI thread |
| `execute_code_async` | `code` | background thread: geometry only. It must not touch `FreeCADGui`, the document tree, `recompute` or `save`; every write is queued with the injected `commit(fn, timeout=120)`, which returns `fn()`'s value or raises `RuntimeError` |
| `execute_code_headless` | `code, timeout=600` | separate `freecadcmd` process — **fails on this box**, see below |
| `get_async_status` | `job_id=""` | state of async jobs (empty = all) |
| `get_view` | `view_name, width=None, height=None, focus_object=None` | screenshot only |
| `insert_part_from_library` | `relative_path, include_screenshot=True, view_name` | Fasteners/parts-library addon |
| `get_parts_list` | — | parts-library tree |
| `reload_document` | `doc_name` | close + reopen from disk (picks up an external write) |
| `run_fem_analysis` | `doc_name, analysis_name, timeout=600, include_screenshot=True, view_name` | CalculiX on a prepared `Fem::AnalysisPython` |

## `obj_type` support in `create_object`

Directly: any type registered in the C++ type system — `Part::*`,
`PartDesign::*`, `Sketcher::*`, `Fem::*`, `App::*`, `Mesh::*`.
Extra factories with mandatory properties:

| type | properties |
|---|---|
| `Part::Tube` | `InnerRadius, OuterRadius, Height` |
| `Draft::Circle` | `Radius` |
| `Draft::Rectangle` | `Length, Height` |
| `Draft::Polygon` | `FacesNumber, Radius` |
| `Draft::Wire` | `Points` (list of `{x,y,z}`), optional `Closed` |

Draft factories name the object themselves — use the returned `object_name`, the
requested name only lands in `Label`. Everything Python-implemented
(`Draft::Point`, `Draft::Ellipse`, compounds with `Links`, …) must go through
`execute_code`.

## `obj_properties` mapping (property_mapper.py)

- `Placement: {"Base": {x,y,z}, "Rotation": {"Axis": {x,y,z}, "Angle": deg}}`
- `Placement` / any `FreeCAD.Vector` property: `{x,y,z}` dict
- `Base`, `Tool`, `Source`, `Profile`: a **string** = object name
- `References`: `[{"object_name": "Box", "face": "Face1"}]` or `[["Box","Face1"]]`
- `ShapeColor`: `[r,g,b]` or `[r,g,b,a]` on the ViewObject
- `ViewObject: {"ShapeColor": [...], "Visibility": true, ...}` → forwarded to the ViewObject
- anything else: `setattr(obj, prop, value)` — so **`Links` (list of objects) is not
  supported**; build `Part::Compound` in `execute_code`.

## Screenshot behaviour (shared by every `include_screenshot` tool)

Implementation: addon `rpc_server/view_manager.py`.

- Captures `FreeCADGui.activeView()` — the view **currently displayed**. If a
  non-3D tab is in front (Start page, TechDraw page, Spreadsheet) it returns
  `The tab in front is not a 3D view (TechDraw page, Start page...); bring the 3D view to the front`
  and no image is produced. → close the Start page, `setActiveSubWindow(doc)`.
- Always applies the requested orientation and `fitAll()` (or `ViewSelection` when
  `focus_object` is given) right before saving, so no manual framing is needed.
- Size: viewport when `width`/`height` given, otherwise scaled so the longest edge
  is 1024 px (cost control for the model payload).
- `saveImage(..., "Current", "Framebuffer")` with a legacy fallback.
- Every returned image is archived by the pi extension `screenshot-archive.ts` to
  `~\Downloads\pi-screenshots\<tool>-<timestamp>.png`.

`include_screenshot=False` on intermediate steps is the single biggest token saver;
ask for images when a decision depends on what is on screen.

## Known failure of one tool when the server is started with `uvx`

`execute_code_headless` →
`Headless FreeCAD script FAILED: freecadcmd not found: install FreeCAD, or pass --freecadcmd to freecad-mcp`.
The `uvx` process does not inherit a FreeCAD installation path (seen on Windows;
the same class of failure happens wherever `freecadcmd` is not on `PATH`).
Either pass `--freecadcmd <path>` to the server, or do not fight it:
use `execute_code` (GUI thread, visibility works there too) or call
`<FreeCAD install>\bin\freecadcmd.exe script.py` from a shell
for batch jobs that must not touch the open GUI session.

## Timeouts

- `execute_code` default GUI budget 90 s; `timeout` raises it (cap 1800) and applies
  to the queue wait *and* the GUI run separately.
- A timeout does not cancel the task: it keeps running and later GUI calls fail
  fast until it finishes. `get_rpc_status` reports the stuck operation — restart
  FreeCAD if it stays stuck.
- `run_fem_analysis` and any big import/export block the GUI thread; never fan out
  parallel MCP calls against them.
