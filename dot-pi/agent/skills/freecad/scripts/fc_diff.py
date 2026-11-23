"""fc_diff.py -- what actually changed between two .FCStd files, headless.

    "C:\\...\\bin\\freecadcmd.exe" fc_diff.py <before.FCStd> <after.FCStd>
                                             [json=<out.json>] [verbose=1]

Why this exists: after "modify feature N" the honest question is *did only that
feature change?*.  Comparing a bounding box or a volume answers nothing (a
diameter change and a depth change can cancel out), and eyeballing properties in
the GUI answers nothing either.  This compares an INPUT-side signature per
object -- modelling properties, every sketch constraint, every sketch geometry
number, attachment offsets -- and deliberately ignores the OUTPUT side
(Shape, Volume, Area, BoundBox), so a rebuild that produces the same inputs is
not reported as a change.

Exit codes: 0 = identical, 1 = different (the diff is printed), 2 = bad usage.
Options are `key=value`: freecadcmd eats any `--xxx` token as its own option.
"""
import json
import os
import sys

import FreeCAD

VOLATILE = {
    "Shape", "BoundBox", "Points", "Mesh", "Matrix",
    "State", "ExpressionEngine", "Label2", "Proxy", "Tag", "MustExecute",
    "ElementMap", "ShapeColor", "Visibility", "DisplayMode", "DisplayModeBody",
    "LineColor", "Transparency", "DiffuseColor", "Colour", "ShapeMaterial",
}
KEEP_TYPES = ("Float", "Integer", "Quantity", "Distance", "Length", "Angle",
              "Percent", "Area", "Volume",
              "Bool", "String", "Enumeration", "Vector", "Position",
              "Direction", "Placement", "Rotation", "Link", "LinkList",
              "LinkSub", "LinkSubList", "MapMode", "FloatList", "IntegerList",
              "StringList")

# Derived properties that move on their own when something else changes.  A
# PartDesign datum plane auto-sizes to the geometry it references, so its
# Length/Width changed 139.6 mm -> 60 mm after an *unrelated* pocket edit and
# turned a clean one-feature diff into a two-feature one (measured).
DERIVED = {
    "PartDesign::Plane": ("Length", "Width"),
    "PartDesign::Line": ("Length",),
    "App::Plane": ("Length", "Width"),
    "App::Line": ("Length",),
}
SKETCH_DERIVED = ("FullyConstrained", "Shape", "Geometry")


def finish(code=0):
    try:
        sys.stdout.flush()
    except Exception:
        pass
    sys.exit(code)


def link_key(value):
    """Stable text for a link, without object reprs (they differ per session)."""
    if value is None:
        return ""
    if isinstance(value, (list, tuple)):
        return "[" + ", ".join(link_key(item) for item in value) + "]"
    name = getattr(value, "Name", None)
    if name:
        return name
    if isinstance(value, (float, int, bool, str)):
        return repr(value)
    return type(value).__name__


def properties(obj):
    out = {}
    skip = DERIVED.get(obj.TypeId, ())
    for prop in getattr(obj, "PropertiesList", []):
        if prop in VOLATILE or prop in skip or prop.startswith("_"):
            continue
        if "Sketch" in obj.TypeId and prop in SKETCH_DERIVED:
            continue
        try:
            kind = obj.getTypeIdOfProperty(prop)
        except Exception:
            kind = ""
        if not any(word in kind for word in KEEP_TYPES):
            continue
        try:
            value = getattr(obj, prop)
        except Exception:
            continue
        if isinstance(value, (int, float, bool, str)):
            out[prop] = value
        elif isinstance(value, (list, tuple)):
            out[prop] = [link_key(item) for item in value] \
                if any(hasattr(item, "Name") for item in value) \
                else [item if isinstance(item, (int, float, bool, str))
                      else type(item).__name__ for item in value]
        elif hasattr(value, "Name"):            # a link
            out[prop] = link_key(value)
        else:
            # Quantity / Placement / Rotation / Vector: str() carries the numbers
            # ('8.0 mm').  Losing it to type(value).__name__ made a real
            # 6 mm -> 8 mm edit compare equal -- measured, not theorised.
            out[prop] = str(value)
    return out


def sketch_signature(sketch):
    """Geometry numbers and constraints -- the real input of a sketch feature.

    Both halves are needed: a sketch drawn from explicit coordinates carries no
    dimensional constraint, so a constraints-only signature would miss a
    legitimate edit, and a geometry-only one would miss a datum change.
    """
    signature = {}
    try:
        for index in range(sketch.GeometryCount):
            item = sketch.Geometry[index]
            numbers = []
            for attr in ("X", "Y", "Z", "Radius", "AngleXU", "StartAngle",
                         "EndAngle", "MajorRadius", "MinorRadius"):
                if hasattr(item, attr):
                    try:
                        numbers.append("%s=%.6g" % (attr, float(getattr(item, attr))))
                    except Exception:
                        pass
            signature["geo%d" % index] = "%s %s" % (type(item).__name__,
                                                   " ".join(numbers))
    except Exception as exc:
        signature["geo_error"] = str(exc)
    try:
        for index, con in enumerate(sketch.Constraints):
            parts = [con.Type]
            for attr in ("Value", "First", "Second", "Third", "Name"):
                got = getattr(con, attr, None)
                if got not in (None, "", 0, 0.0):
                    parts.append("%s=%s" % (attr, got))
            signature["con%d" % index] = " ".join(parts)
    except Exception as exc:
        signature["con_error"] = str(exc)
    for attr in ("MapMode", "AttachmentOffset", "GeometryCount"):
        try:
            value = getattr(sketch, attr)
            signature[attr] = link_key(value) if not hasattr(value, "x") \
                else "(%g,%g,%g)" % (value.x, value.y, value.z)
        except Exception:
            pass
    return signature


def object_signature(doc):
    signature = {}
    for obj in doc.Objects:
        entry = {"type": obj.TypeId, "label": obj.Label}
        entry.update({"prop:" + key: value
                      for key, value in properties(obj).items()})
        if "Sketch" in obj.TypeId:
            entry.update({"sketch:" + key: value
                          for key, value in sketch_signature(obj).items()})
        signature[obj.Name] = entry
    return signature


def load(path):
    """Open a file and return (document, signature), then CLOSE it again.

    Two copies of the same model keep the *internal* document name, so opening
    the second one while the first is still open silently hands back the first
    document and the diff compares a file with itself -- measured, it reported
    IDENTICAL for a 6 mm -> 8 mm pocket edit.  One document open at a time, and
    the file path is checked before the signature is trusted.
    """
    doc = FreeCAD.openDocument(path)
    doc = FreeCAD.getDocument(doc.Name)
    opened = os.path.normcase(os.path.abspath(doc.FileName or ""))
    wanted = os.path.normcase(os.path.abspath(path))
    if opened and opened != wanted:
        raise RuntimeError("openDocument(%s) gave %s (document %r) -- is a file "
                           "with the same internal name already open?"
                           % (path, doc.FileName, doc.Name))
    try:
        return doc.Name, object_signature(doc)
    finally:
        FreeCAD.closeDocument(doc.Name)


def main():
    argv = sys.argv
    if len(argv) < 4:
        print("usage: freecadcmd fc_diff.py <before.FCStd> <after.FCStd> "
              "[json=out.json] [verbose=1]")
        finish(2)
    before_path, after_path = os.path.abspath(argv[2]), os.path.abspath(argv[3])
    out_json = None
    verbose = False
    for token in argv[4:]:
        if token.startswith("json="):
            out_json = os.path.abspath(token.split("=", 1)[1])
        elif token.startswith("verbose="):
            verbose = token.split("=", 1)[1] not in ("0", "false", "False")
    for path in (before_path, after_path):
        if not os.path.isfile(path):
            print("ERROR: no such file: %s" % path)
            finish(2)

    print("before : %s (%d bytes)" % (before_path, os.path.getsize(before_path)))
    print("after  : %s (%d bytes)" % (after_path, os.path.getsize(after_path)))
    before_doc, before = load(before_path)
    after_doc, after = load(after_path)
    print("documents: %r -> %r" % (before_doc, after_doc))

    added = sorted(set(after) - set(before))
    removed = sorted(set(before) - set(after))
    changed = []
    detail = {}
    for name in sorted(set(before) & set(after)):
        old, new = before[name], after[name]
        deltas = {}
        for key in sorted(set(old) | set(new)):
            if key in ("type", "label"):
                continue
            if old.get(key) != new.get(key):
                deltas[key] = [old.get(key), new.get(key)]
        if old.get("type") != new.get("type"):
            deltas["type"] = [old.get("type"), new.get("type")]
        if deltas:
            changed.append(name)
            detail[name] = deltas

    report = {"before": before_path, "after": after_path,
              "added": added, "removed": removed, "changed": changed,
              "detail": detail, "identical": not (added or removed or changed)}
    print("\nobjects: %d -> %d" % (len(before), len(after)))
    if added:
        print("ADDED  : %s" % ", ".join(added))
    if removed:
        print("REMOVED: %s" % ", ".join(removed))
    for name in changed:
        props = [key.split(":", 1)[1] for key in detail[name]]
        print("CHANGED: %-20s (%s) %d propert%s: %s"
              % (name, after[name].get("type"), len(props),
                 "y" if len(props) == 1 else "ies", ", ".join(sorted(props))))
        if verbose:
            for key, (old, new) in sorted(detail[name].items()):
                print("    %-28s %r -> %r" % (key, old, new))

    # Grouping note: a single user edit can emit several property deltas on the
    # SAME object (Hole.Diameter also drags ThreadDiameter), so callers must read
    # `changed` (a list of OBJECTS), never the number of properties.
    print("\nchanged objects == %r" % (changed,))
    print("RESULT: %s" % ("IDENTICAL" if report["identical"] else "DIFFERENT"))

    if out_json:
        with open(out_json, "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=1, default=str)
        print("JSON: %s" % out_json)
    finish(0 if report["identical"] else 1)


main()
