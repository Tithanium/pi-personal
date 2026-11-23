# GUI scripting — Qt panels, Coin3D drawing, screenshots

Everything here was measured on FreeCAD 1.1.4 / Windows 11. Re-measure before
trusting the numbers on another box; the *shapes* of the traps have been stable.

## Two libraries, two jobs

```python
from PySide import QtCore, QtGui, QtWidgets   # the UI
import pivy.coin as coin                      # the 3D scene graph (Coin3D)
```

The 3D view of a document is a `Gui::View3DInventor`; its scene graph is
`view.getSceneGraph()`, its camera `view.getCameraNode()`.

```python
view = FreeCADGui.activeDocument().activeView()
root = view.getSceneGraph()          # an SoSeparator
cam  = view.getCameraNode()          # SoPerspectiveCamera or SoOrthographicCamera
```

## Drawing into the 3D view

- **Always-visible annotation** (a number, a label, a leader): put it inside
  `SoAnnotation`. It ignores the depth buffer and is drawn last, so it reads even
  when the feature is behind the part — that is the point.
- **Geometry that must respect depth** (highlighted faces, outlines): plain
  `SoSeparator` with depth testing on.
- FreeCAD's own viewer also contains an `SoClipPlane` when section view is on.
  Coin only clips what is traversed **after** the clip plane, so an overlay you
  append at the end is unaffected by the section. Insert annotation nodes
  **before** the first `SoClipPlane` if you want the section to clip them too.

Minimum working text node:

```python
sep = coin.SoSeparator()
sep.addChild(coin.SoAnnotation())               # draw over everything
font = coin.SoFont(); font.name = "Arial"; font.size = 40
txt = coin.SoText2(); txt.string = "5"; txt.justification = coin.SoText2.CENTER
trans = coin.SoTranslation()
sep.addChild(font); sep.addChild(coin.SoBaseColor()); sep.addChild(trans); sep.addChild(txt)
root.addChild(sep)          # later: root.removeChild(sep)
```

Measured traps, one line each:

| trap | rule |
|---|---|
| `SoText2` ignores `SoFont.size` with the default bitmap font | set `font.name = "Arial"` first; size 40 then gives ~28 px cap height, the built-in font caps near 20 px |
| two identical strings in one scene graph | drawn at increasing screen offsets (a duplicated-string halo drifts) — use one text plus a filled plate behind it |
| `SoMarkerSet.markerIndex` | it is `SoMFInt32`; the usable cross style is `CROSS_5_5` |
| removing a node | `SoAnnotation` has no `getParent()`; keep the child reference and call `sceneGraph.removeChild(node)` |
| counting children | `SoSeparator` has **no** `count`, `len()` or `width`; use `getNumChildren()` + `getChild(i)`. A `SoChildList` is not a list: `getChildren().getLength()` |
| node field access | a Coin field is `SoSF*`/`SoMF*`, not a Python attribute of the value: `SoCoordinate3.point` is an `SoMFVec3f` — use `.getValues()` / `.set1Value(i, v)` / `.setValue(v)`; iterating it works, indexing and `len()` do not |
| string conversion | Coin hands back `SbName`/`SbString`, not `str`: `"%s" % node.getName()` or `str(name.getValue())`, otherwise `TypeError: can only concatenate str (not "SbName") to str` |
| view geometry | the view has no `.width`/`.height` — `view.getSize()` returns `(w, h)`; there is no `FreeCADGui.listViews()` |
| cached Qt window | `RuntimeError: Internal C++ object (QMainWindow) already deleted` after the main window is rebuilt — re-fetch `FreeCADGui.getMainWindow()` at every use instead of caching it in a closure or a global |
| material colour | `App::Material` and `ViewObject.ShapeAppearance` expose different names (`AttributeError: 'App.Material' object has no attribute 'Diffuse'`); probe with `hasattr` then set, and prefer `ViewObject.ShapeColor` for plain colour |
| `View3DInventorPy` | has no `getViewportRegion()`; take the aspect from `view.getSize()` |
| `view.fitAll()` | replaces the camera node and undoes a pre-set orientation; re-orient **after** it, not before |
| screen position of a 3D point | `cam.projectToScreen(SbVec3f(x,y,z))` returns NDC `[-1,1]`; convert with your own frame mapping |
| turning a screen slot back into a world point | `SbViewVolume.getPlanePoint(depth, ndc_x, ndc_y)` |
| perspective vs orthographic | `SoPerspectiveCamera` **also** has `height`, but its world extent follows the field of view *and the live viewport aspect*; shrinking the image by scaling `height` **and** moving back shrinks it twice (zoom²). Push back for perspective, set `height` for ortho |
| framing after `fitAll` | FreeCAD queues view commands: pump with `FreeCADGui.updateGui()` and re-check the orientation, retrying a few times |
| `Gui.AnimationDuration` (500 ms default) | keeps moving the camera after you framed it; set it to 0 for a run and restore it afterwards |
| draw style for `saveImage` | `view.setOverrideMode("Wireframe" / "Flat Lines" / ...)` is the switch that a saved image honours |
| section view | `view.toggleClippingPlane()` / `hasClippingPlane()` add exactly one `SoClipPlane` child |
| polygon offset | apply `SoPolygonOffset` to **fills only** and keep it small; on outlines it pushes lines past the surface and defeats the depth test (measured: 1 px diagonal across a pocket mouth) |
| fragile faces | a closed face set has no topological boundary; the outline is the set of edges used **once** by the set, and a mouth must not emit an interior chord |

## Panels and dialogs

```python
class Panel(QtWidgets.QWidget):
    def __init__(self):
        super(Panel, self).__init__()
        self.setObjectName("MyMacro_Panel")
        row = QtWidgets.QHBoxLayout(self)
        self.go = QtWidgets.QPushButton("Number features")
        self.go.clicked.connect(self.on_number)
        row.addWidget(self.go)

main = FreeCADGui.getMainWindow()
dock = main.findChild(QtWidgets.QDockWidget, "MyMacro_Dock")  # reuse on re-run
if dock is None:
    dock = QtWidgets.QDockWidget("My macro", main)
    dock.setObjectName("MyMacro_Dock")
    dock.setWidget(Panel())
    main.addDockWidget(QtCore.Qt.RightDockWidgetArea, dock)
```

- `QApplication.instance()` already exists inside FreeCAD — never construct a
  second one.
- Under `freecadcmd`, PySide imports but `FreeCADGui.getMainWindow` does not
  exist: guard every GUI path with `hasattr`, or the headless check of the same
  file dies.
- A dock widget **narrows the 3D view**, and the view is what screenshots show;
  state that in any evidence you produce with the panel open.
- Widgets only reflect model state if you re-read it: after a filter change,
  rebuild the list with signals blocked (`blockSignals(True)` around
  `clear()` + `addItem()`), or Qt's `currentRowChanged` will call your handlers
  with numbers the user never chose.

## Screenshots

```python
view.saveImage(path, 1200, 900, "White")           # real pixels with the "White" background
FreeCADGui.getMainWindow().grab().save(path)       # whole window, always works
```

Measured on this box: `saveImage(..., "White")` **does** return a real image; what
comes back blank is `saveImage(..., "Framebuffer")` and
`Gui::View3DInventor.grab()`, even for a healthy view — and the screenshot bundled
in an MCP tool result can be blank too. **A blank image therefore proves nothing
by itself**: use a non-Framebuffer background, or `getMainWindow().grab()` from
inside the process, and treat a desktop grab of the file reopened by `freecad.exe`
as the authority.

Two more: two renders of the identical state differ in bytes (multisample jitter),
so evidence equality must be asserted on measured geometry, never on file hashes;
and the tab in front decides what is captured — close the *Start* page and
front your document subwindow first.

## Timing

Nothing in the GUI is synchronous with your script. After any camera, visibility
or style change: `FreeCADGui.updateGui()` (with `QApplication.processEvents()` if
you are inside a slot), then read the state back and assert **that**, not the
call's return value.
