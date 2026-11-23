"""Force a FreeCAD document into a state that is VISIBLE ON OPEN, and prove it.

Run through the freecad MCP server's `execute_code` tool (it runs on the GUI thread,
so ViewObject / FreeCADGui / fitAll work):

    CONFIG = {"doc": "MyDoc",
              "keep": ["Base", "Cover", "Cover_mirror"],
              "container": "Assembly",
              "colors": {"Base": [0.80,0.82,0.85], "Cover": [0.25,0.55,0.85]},
              "view": "Isometric",
              "save": True}
    exec(open("<skill-dir>/scripts/show_parts.py", encoding="utf-8").read())

CONFIG keys (all optional)
  doc               document name; defaults to FreeCAD.ActiveDocument
  keep              names of the objects that must be drawn. Omitted/empty = every
                    object owning a non-null solid
  colors            {name: [r,g,b] or [r,g,b,a]} -> ShapeColor
  container         App::Part (or group) holding the pieces. It is made VISIBLE,
                    because a hidden container hides all its children (see below)
  container_visible default True; set False only for a container whose children you
                    intentionally hide
  display_mode_body default "Tip" for every PartDesign::Body of the keep-set.
                    "Through" renders NOTHING for bodies built outside the GUI
  extras_visible    names of helpers to leave visible too (reference planes...)
  view              Isometric|Front|Top|Right|Back|Left|Bottom|Dimetric|Trimetric
  margin            multiplicative camera margin after fitAll, default 1.0
  save              True -> doc.saveAs(<fresh path>) when `out` is set, else
                    doc.save(). Saving from the GUI is what writes GuiDocument.xml
  out               path for saveAs (a path that does NOT exist yet)

Why each rule exists (all measured on FreeCAD 1.1.4):
  * an `App::Part` with Visibility=False hides its children even when every child
    has Visibility=True -> the 3D view is EMPTY while every flag says visible;
  * a `PartDesign::Body` added by a headless build renders nothing while
    DisplayModeBody="Through"; switching it to "Tip" draws it (20 jaw plates and a
    0.1 mm wafer appeared immediately on the case that motivated this script);
  * a camera saved while the scene held nothing comes out as height≈0 with a
    near/far slab a fraction of a mm thick, i.e. the file reopens blank. So: make
    things visible FIRST, then fitAll, then save;
  * fitAll's camera height tracks the bounding-sphere diameter of the objects that
    are really in the scene, which gives a numeric test for "is every piece drawn":
    compare it with the diagonal of the kept shapes (see camera_gate()).

Prints a report and ends with SHOW-OK <n visible> / SHOW-FAIL <reason>.
"""
import os
import re

import FreeCAD
import FreeCADGui

_VIEWS = ("Isometric", "Front", "Top", "Right", "Back", "Left", "Bottom",
          "Dimetric", "Trimetric")


def _err(msg):
    print("show_parts ERROR: " + str(msg))


def _fail(msg):
    """An error that makes the end state unacceptable."""
    global _HARD_FAIL
    _HARD_FAIL = True
    print("show_parts ERROR: " + str(msg))


_HARD_FAIL = False


def get_doc(cfg):
    name = cfg.get("doc")
    if name:
        doc = FreeCAD.getDocument(name)
        if doc is None:
            _err("document %r is not open (open: %s)"
                 % (name, sorted(FreeCAD.listDocuments().keys())))
            return None
        return doc
    doc = FreeCAD.ActiveDocument
    if doc is None:
        _err("no active document and CONFIG['doc'] is not set (open: %s)"
             % (sorted(FreeCAD.listDocuments().keys()),))
    return doc


def activate(doc):
    FreeCAD.setActiveDocument(doc.Name)
    FreeCAD.ActiveDocument = doc
    try:
        FreeCADGui.ActiveDocument = FreeCADGui.getDocument(doc.Name)
    except Exception as exc:
        _err("FreeCADGui.ActiveDocument could not be set for %r (%s: %s)"
             % (doc.Name, type(exc).__name__, exc))
    return doc


def front_3d_view(doc):
    """Close the Start page, raise THIS document's 3D sub-window, return its view.

    Titles are ``<Label> : <n>[*]``. Match the label EXACTLY: two documents of the
    same family (``02_seringue_cardan`` vs ``02_seringue_cardanV3``) otherwise
    collide on a prefix and every measurement below is taken on the wrong view.
    """
    mw = FreeCADGui.getMainWindow()
    try:
        from PySide import QtWidgets
    except Exception as exc:
        _err("PySide unavailable (%s: %s)" % (type(exc).__name__, exc))
        return None
    for sub in mw.findChildren(QtWidgets.QMdiSubWindow):
        if (sub.windowTitle() or "").strip() == "Start":
            sub.close()
    wanted = {doc.Name}
    for attr in ("Label", "Label2"):
        val = getattr(doc, attr, None)
        if val:
            wanted.add(val)
    target = None
    for sub in mw.findChildren(QtWidgets.QMdiSubWindow):
        title = sub.windowTitle() or ""
        head = title.split(":")[0].strip()
        if head in wanted:
            target = sub
            break
    if target is None:
        _err("no MDI sub-window for %r (titles: %s)"
             % (doc.Name, [s.windowTitle() for s in mw.findChildren(QtWidgets.QMdiSubWindow)]))
        return None
    mw.setActiveSubWindow(target)
    try:
        target.widget().setFocus()
    except Exception:
        pass
    mw.activateWindow()
    mw.raise_()
    if FreeCAD.ActiveDocument is None or FreeCAD.ActiveDocument.Name != doc.Name:
        activate(doc)
    av = FreeCADGui.activeView()
    if av is None:
        _err("the sub-window of %r holds no 3D view" % doc.Name)
    return av


def shape_objects(doc):
    out = []
    for obj in doc.Objects:
        shp = getattr(obj, "Shape", None)
        if shp is None:
            continue
        try:
            if shp.isNull() or len(shp.Solids) == 0:
                continue
        except Exception:
            continue
        out.append(obj.Name)
    return out


def apply_visibility(doc, keep, container, container_visible, extras):
    """Visibility = (name in keep) or (extras) or (container when visible)."""
    keep = set(keep) | set(extras or [])
    if container and container_visible:
        keep.add(container)
    touched, no_view, missing = 0, [], []
    known = set(o.Name for o in doc.Objects)
    for name in keep:
        if name not in known:
            missing.append(name)
    for obj in doc.Objects:
        view = getattr(obj, "ViewObject", None)
        if view is None:
            if obj.Name in keep:
                no_view.append(obj.Name)
            continue
        try:
            view.Visibility = obj.Name in keep
            touched += 1
        except Exception as exc:
            _err("Visibility on %r failed (%s: %s)" % (obj.Name, type(exc).__name__, exc))
    return touched, no_view, missing


def apply_display_mode_body(doc, keep, mode):
    if not mode:
        return
    for name in keep:
        obj = doc.getObject(name)
        view = getattr(obj, "ViewObject", None) if obj else None
        if view is None or not hasattr(view, "DisplayModeBody"):
            continue                       # e.g. Part::Mirroring: nothing to set
        try:
            view.DisplayModeBody = mode
        except Exception as exc:
            _err("DisplayModeBody on %r failed (%s: %s)" % (name, type(exc).__name__, exc))


def _rgba(value):
    if not isinstance(value, (list, tuple)) or len(value) not in (3, 4):
        raise ValueError("expected [r, g, b] or [r, g, b, a], got %r" % (value,))
    vals = [float(v) for v in value]
    return tuple(vals + [1.0] * (4 - len(vals)))


def apply_colors(doc, colors):
    for name, value in (colors or {}).items():
        obj = doc.getObject(name)
        if obj is None:
            _err("color target %r not found" % name)
            continue
        view = getattr(obj, "ViewObject", None)
        if view is None or not hasattr(view, "ShapeColor"):
            _err("object %r has no ShapeColor (type %s)" % (name, obj.TypeId))
            continue
        try:
            view.ShapeColor = _rgba(value)
        except Exception as exc:
            _err("ShapeColor on %r failed (%s: %s)" % (name, type(exc).__name__, exc))


def expected_diagonal(doc, keep):
    """Diagonal of the union bounding box of the kept shapes = fit height scale."""
    lo = [1e30] * 3
    hi = [-1e30] * 3
    for name in keep:
        obj = doc.getObject(name)
        shp = getattr(obj, "Shape", None) if obj else None
        if shp is None:
            continue
        try:
            if shp.isNull():
                continue
            bb = shp.BoundBox
        except Exception:
            continue
        for i, (a, b) in enumerate(((bb.XMin, bb.XMax), (bb.YMin, bb.YMax), (bb.ZMin, bb.ZMax))):
            lo[i] = min(lo[i], a)
            hi[i] = max(hi[i], b)
    if lo[0] > hi[0]:
        return None, None
    import math
    return math.sqrt(sum((h - l) ** 2 for l, h in zip(lo, hi))), (lo, hi)


def camera_numbers(av):
    cam = av.getCamera()
    def num(key):
        m = re.search(r"%s\s+([-\d.eE+]+)" % key, cam)
        return float(m.group(1)) if m else None
    return cam, num("height"), num("nearDistance"), num("farDistance")


def camera_gate(doc, keep, av, margin):
    """Numeric proof that every kept piece is really in the 3D scene.

    fitAll() sizes the camera from the objects present in the scene. Its height is
    ~the bounding-sphere diameter, i.e. ~the diagonal of the union bbox, so a
    camera clearly smaller than the expected diagonal means some piece never made
    it into the scene (exactly what a hidden App::Part or a "Through" body does).
    """
    diag, ext = expected_diagonal(doc, keep)
    if not diag:
        return None
    if margin and margin != 1.0:
        cam, h, n, f = camera_numbers(av)
        cam2 = re.sub(r"height\s+[-\d.eE+]+", "height %.6f" % (h * margin), cam)
        cam2 = re.sub(r"nearDistance\s+[-\d.eE+]+", "nearDistance %.6f" % (n - abs(f - n) * 0.2), cam2)
        cam2 = re.sub(r"farDistance\s+[-\d.eE+]+", "farDistance %.6f" % (f + abs(f - n) * 0.2), cam2)
        av.setCamera(cam2)
        FreeCADGui.updateGui()
    cam, h, n, f = camera_numbers(av)
    ratio = h / diag if h else 0.0
    span = (f - n) if (n is not None and f is not None) else 0.0
    ok = 0.85 <= ratio <= 1.8 and span > 0.05 * diag
    print("camera        : height=%.2f near=%s far=%s | expected diag=%.2f | ratio=%.3f | %s"
          % (h or -1, n, f, diag, ratio, "CAMERA-OK" if ok else "CAMERA-BAD"))
    if not ok:
        _fail("the fitted camera does not match the kept geometry (ratio %.2f, span %.2f): "
              "at least one piece is NOT in the 3D scene - check the container "
              "Visibility and DisplayModeBody" % (ratio, span))
    return ok


def apply_view(av, view_name):
    if av is None:
        av = FreeCADGui.activeView()
    if view_name not in _VIEWS:
        _err("unknown view %r (allowed: %s)" % (view_name, ", ".join(_VIEWS)))
        return None
    if av is None or not hasattr(av, "saveImage"):
        _err("the tab in front is not a 3D view (Start page / TechDraw page?): "
             "call front_3d_view() first")
        return None
    method = getattr(av, "view" + view_name, None)
    if callable(method):
        method()
    else:
        FreeCADGui.runCommand("Std_View" + ("Rear" if view_name == "Back" else view_name))
    av.fitAll()
    FreeCADGui.updateGui()
    return av


def report(doc, keep, container):
    part = doc.getObject(container) if container else None
    print("document      : %s | %s | %d objects"
          % (doc.Name, doc.FileName or "(unsaved)", len(doc.Objects)))
    if container:
        if part is None:
            _err("container %r not found" % container)
        else:
            pv = getattr(part, "ViewObject", None)
            print("container     : %s %s | children=%d | visible=%s | DisplayMode=%s"
                  % (part.Name, part.TypeId, len(getattr(part, "Group", [])),
                     getattr(pv, "Visibility", None), getattr(pv, "DisplayMode", None)))
            if getattr(pv, "Visibility", False) is False:
                _fail("the container is HIDDEN: its children will not be drawn, "
                      "whatever their own Visibility says")
    visible = sorted(o.Name for o in doc.Objects
                     if getattr(getattr(o, "ViewObject", None), "Visibility", False))
    print("visible (%d)  : %s" % (len(visible), visible))
    for name in sorted(keep):
        obj = doc.getObject(name)
        if obj is None:
            print("  MISSING      %s" % name)
            continue
        shp = getattr(obj, "Shape", None)
        if shp is None:
            print("  %-28s %-22s no Shape (group)" % (name, obj.TypeId))
            continue
        view = getattr(obj, "ViewObject", None)
        try:
            print("  %-28s %-22s solids=%d vol=%.1f valid=%s vis=%s DMB=%s"
                  % (name, obj.TypeId, len(shp.Solids), shp.Volume, shp.isValid(),
                     getattr(view, "Visibility", None),
                     getattr(view, "DisplayModeBody", "-")))
        except Exception as exc:
            print("  %-28s %-22s shape read failed (%s: %s)"
                  % (name, obj.TypeId, type(exc).__name__, exc))


def main():
    cfg = globals().get("CONFIG", {}) or {}
    doc = get_doc(cfg)
    if doc is None:
        print("SHOW-FAIL no document")
        return
    activate(doc)

    keep = list(cfg.get("keep") or shape_objects(doc))
    container = cfg.get("container")
    container_visible = cfg.get("container_visible", True)

    touched, no_view, missing = apply_visibility(
        doc, keep, container, container_visible, cfg.get("extras_visible"))
    apply_display_mode_body(doc, keep, cfg.get("display_mode_body", "Tip"))
    apply_colors(doc, cfg.get("colors"))
    if missing:
        _fail("keep entries not present in the document: %s" % missing)
    if no_view:
        _fail("keep entries with no ViewObject (cannot be shown): %s" % no_view)

    try:
        doc.recompute()
    except Exception as exc:
        _err("recompute failed (%s: %s)" % (type(exc).__name__, exc))

    av = apply_view(front_3d_view(doc), cfg.get("view") or "Isometric")
    report(doc, keep, container)
    gate = camera_gate(doc, keep, av, float(cfg.get("margin") or 1.0)) if av else None

    if cfg.get("save"):
        out = cfg.get("out")
        try:
            if out:
                doc.saveAs(out)          # fresh path: no .FCBak rename, no lock
                path = out
            else:
                doc.save()
                path = doc.FileName
            size = os.path.getsize(path) if path and os.path.exists(path) else -1
            print("saved         : %s (%d bytes)" % (path, size))
        except Exception as exc:
            _fail("save failed (%s: %s) - if it says read-only, the GUI holds the "
                  "file: use saveAs to a new path, then swap it with FreeCAD closed"
                  % (type(exc).__name__, exc))

    visible = [o.Name for o in doc.Objects
               if getattr(getattr(o, "ViewObject", None), "Visibility", False)]
    if not visible:
        print("SHOW-FAIL nothing is visible")
    elif gate is False or _HARD_FAIL:
        print("SHOW-FAIL visibility/camera check did not pass (see ERROR lines above)")
    else:
        print("SHOW-OK %d visible" % len(visible))
        print("next: prove it on the FILE, not the session -> close FreeCAD, launch "
              "freecad.exe <file>, screenshot the desktop")


main()
