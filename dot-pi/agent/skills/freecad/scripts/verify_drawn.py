"""Prove that the intended objects are actually DRAWN, and save PNG evidence.

`ViewObject.Visibility = True` is not proof: FreeCAD 1.1.4 keeps some objects
(`Part::Mirroring`, a Body built on `BaseFeature`) with a valid shape and a full
Coin graph while never rendering them. This script samples the viewport with
`ActiveView.getObjectsInfo()` and reports a hit count per object.

Run through the freecad MCP server's `execute_code` (GUI thread):

    CONFIG = {"doc": "MyDoc",
              "keep": ["Base", "Cover", "Cover_mirror"],
              "out": os.path.join(tempfile.gettempdir(), "freecad_check"),
              "view": "Isometric",
              "shots": ["Isometric", "Top"],
              "grid": 18}
    exec(open("<skill-dir>/scripts/verify_drawn.py", encoding="utf-8").read())

CONFIG keys (all optional)
  doc     document name; defaults to FreeCAD.ActiveDocument
  keep    names that must be drawn; defaults to every currently visible object
  out     folder for the PNGs; defaults to %TEMP%\\freecad_mcp_check
  view    orientation used for the pixel test (default Isometric)
  shots   orientations to save (default [view]); [] = no PNG
  grid    sampling grid per axis (default 18 -> 324 probes; 0 disables the test)
  width / height  PNG size (default 1000 x 700)

Ends with DRAWN-OK <n objects> or DRAWN-FAIL <names/why>.
"""
import os
import tempfile

import FreeCAD
import FreeCADGui

_VIEWS = ("Isometric", "Front", "Top", "Right", "Back", "Left", "Bottom",
          "Dimetric", "Trimetric")


def _err(msg):
    print("verify_drawn ERROR: " + str(msg))


def _doc(cfg):
    name = cfg.get("doc")
    if name:
        doc = FreeCAD.getDocument(name)
        if doc is None:
            _err("document %r is not open (open: %s)"
                 % (name, sorted(FreeCAD.listDocuments().keys())))
        return doc
    doc = FreeCAD.ActiveDocument
    if doc is None:
        _err("no active document and CONFIG['doc'] is not set")
    return doc


def _front(doc):
    """Raise the document MDI sub-window; return the displayed 3D view or None."""
    try:
        from PySide import QtWidgets
        mw = FreeCADGui.getMainWindow()
        for sub in mw.findChildren(QtWidgets.QMdiSubWindow):
            if (sub.windowTitle() or "").strip() == "Start":
                sub.close()
        stem = doc.FileName.replace("\\", "/").rsplit("/", 1)[-1].rsplit(".", 1)[0]
        for sub in mw.findChildren(QtWidgets.QMdiSubWindow):
            title = sub.windowTitle() or ""
            if doc.Name in title or (stem and stem[:12] in title):
                mw.setActiveSubWindow(sub)
                mw.activateWindow()
                break
    except Exception as exc:
        _err("could not raise the document window (%s: %s)" % (type(exc).__name__, exc))
    FreeCAD.setActiveDocument(doc.Name)
    FreeCAD.ActiveDocument = doc
    view = FreeCADGui.activeView()
    if view is None or not hasattr(view, "saveImage"):
        _err("the tab in front is not a 3D view (Start page / TechDraw page?)")
        return None
    return view


def _orient(view, view_name):
    if view_name not in _VIEWS:
        _err("unknown view %r (allowed: %s)" % (view_name, ", ".join(_VIEWS)))
        return False
    method = getattr(view, "view" + view_name, None)
    if callable(method):
        method()
    else:
        FreeCADGui.runCommand("Std_View" + ("Rear" if view_name == "Back" else view_name))
    view.fitAll()
    FreeCADGui.updateGui()
    return True


def hit_test(view, grid):
    """Return {object_name: number of probes that hit it}.

    getObjectsInfo() returns a LIST of dicts (not a dict) - iterating it is the
    only safe form.
    """
    hits = {}
    if not grid:
        return hits
    try:
        width, height = view.getSize()
        width, height = int(width), int(height)
    except Exception as exc:
        _err("could not read the view size (%s: %s)" % (type(exc).__name__, exc))
        return hits
    for i in range(1, grid):
        for j in range(1, grid):
            try:
                info = view.getObjectsInfo((int(width * i / grid), int(height * j / grid)))
            except Exception as exc:
                _err("getObjectsInfo failed (%s: %s)" % (type(exc).__name__, exc))
                return hits
            for item in info or []:
                name = item.get("Object") if isinstance(item, dict) else None
                if name:
                    hits[name] = hits.get(name, 0) + 1
    return hits


def save_png(view, folder, tag, width, height):
    path = os.path.join(folder, tag + ".png")
    try:
        view.saveImage(path, width, height, "Current", "Framebuffer")
    except TypeError:                                   # FreeCAD < 1.0 signature
        view.saveImage(path, width, height, "Current")
    return path, (os.path.getsize(path) if os.path.exists(path) else -1)


def main():
    cfg = globals().get("CONFIG", {}) or {}
    doc = _doc(cfg)
    if doc is None:
        print("DRAWN-FAIL no document")
        return
    view = _front(doc)
    if view is None:
        print("DRAWN-FAIL no 3D view in front (screenshots impossible)")
        return

    keep = list(cfg.get("keep") or [o.Name for o in doc.Objects
                                    if getattr(getattr(o, "ViewObject", None), "Visibility", False)])
    view_name = cfg.get("view") or "Isometric"
    grid = int(cfg.get("grid", 18))
    out = cfg.get("out") or os.path.join(tempfile.gettempdir(), "freecad_mcp_check")
    try:
        os.makedirs(out, exist_ok=True)
    except Exception as exc:
        _err("cannot create output folder %r (%s: %s)" % (out, type(exc).__name__, exc))

    if not _orient(view, view_name):
        print("DRAWN-FAIL bad view")
        return
    hits = hit_test(view, grid)

    print("document      : %s | objects %d | view %s %s"
          % (doc.Name, len(doc.Objects), view_name, tuple(view.getSize())))
    print("pixel probes  : %d" % (grid * grid if grid else 0))
    not_drawn, not_visible = [], []
    for name in sorted(keep):
        obj = doc.getObject(name)
        if obj is None:
            not_visible.append(name + "(missing)")
            print("  MISSING      %s" % name)
            continue
        count = hits.get(name, 0)
        flag = getattr(getattr(obj, "ViewObject", None), "Visibility", None)
        shp = getattr(obj, "Shape", None)
        vol = "%.1f" % shp.Volume if shp is not None and not shp.isNull() else "n/a"
        print("  %-30s %-22s hits=%-4d visible=%-5s vol=%s"
              % (name, obj.TypeId, count, flag, vol))
        if shp is None:
            continue
        if not flag:
            not_visible.append(name)
        elif count == 0:
            not_drawn.append(name)

    width, height = int(cfg.get("width", 1000)), int(cfg.get("height", 700))
    for tag in (cfg.get("shots") if cfg.get("shots") is not None else [view_name]):
        if not _orient(view, tag):
            continue
        path, size = save_png(view, out, "%s_%s" % (doc.Name, tag), width, height)
        print("  png %-28s %7d bytes  %s" % (tag, size, path))

    if not keep:
        print("DRAWN-FAIL nothing is visible in %r" % doc.Name)
    elif not_visible:
        print("DRAWN-FAIL %d kept object(s) are not even flagged visible: %s"
              % (len(not_visible), not_visible))
    elif not_drawn:
        print("DRAWN-FAIL %d object(s) flagged visible but not drawn: %s"
              % (len(not_drawn), not_drawn))
        print("             -> FIRST run this same probe on an untouched reference file:")
        print("                if it also reports 0 hits, the picking probe is broken in")
        print("                this session and this verdict means nothing. Otherwise check,")
        print("                in this order: (1) the owning App::Part Visibility (a hidden")
        print("                container hides all its children), (2) DisplayModeBody='Tip'")
        print("                on every PartDesign::Body, (3) the camera gate of")
        print("                show_parts.py. Do NOT add Part::Compound display proxies.")
    else:
        print("DRAWN-OK %d object(s) drawn and verified" % len(keep))


main()
