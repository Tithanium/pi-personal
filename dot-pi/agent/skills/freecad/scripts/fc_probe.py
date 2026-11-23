"""fc_probe.py -- read-only inventory of a FreeCAD document, headless.

    freecadcmd.exe fc_probe.py <model.FCStd> [detail=summary|full]
        [section=tally,roots,bodies,datums,expressions,anomalies,shapes]
        [json=1|json=<out.json>] [limit=<n>]

Why this exists: reading a .FCStd through the GUI is slow, needs a human, and
hides the facts that matter -- which object is the Body's Tip, which sketch/datum
feeds which feature, which datum nobody uses any more, whether a shape is still
Touched/Invalid, and in which order the model tree lists the children (the thing
a "regroup the operations" request is actually about).

Default output is a SUMMARY that fits on one screen. `detail=full` adds the
per-object modelling properties, every sketch's geometry/constraints, and the
untruncated lists. `json=1` always writes the complete report into %TEMP%.

Never writes to the model or to its folder: it opens the file, reads, prints,
exits without saving.

Exit codes: 0 probed, 1 file missing, 2 bad usage, 3 internal error (traceback
printed -- see the trap note below).

freecadcmd traps this script handles for you (all measured on 1.1.4):
  * sys.argv[0] is freecadcmd.exe and sys.argv[1] is THIS script, so arguments
    start at sys.argv[2];
  * __name__ is the module basename, never '__main__';
  * stdout is lost at exit unless flushed -> finish();
  * a path-looking argument (contains '\\' or ':' or a known CAD extension) is
    ALSO opened by FreeCAD after the script starts -- which prints a long
    "Importing project files" progress bar. Pass the model path as argv[2] only
    (freecadcmd then opens it a second time: ~6 s and ~100 noise lines) or, to
    skip that entirely, export FC_MODEL=<path> and call the script with no path;
  * an UNCAUGHT exception makes freecadcmd run the script a SECOND time and then
    print only one line -- "Exception while processing file: <script> ['X' object
    has no attribute 'y']" -- with NO traceback. That is why main() below is
    wrapped: a doubled output block is the signature of an uncaught exception,
    not of double execution.

Why the Body walk looks the way it does: `BaseFeature` is the only property that
means "previous feature in this Body". `Base` is per-type -- a Base::Vector on
PartDesign::Revolution, a LinkSub on Fillet, a shape elsewhere -- so falling back
to it walks into a Vector and dies on `.Name` (measured: any Body whose FIRST
feature is a Revolution/Groove/Helix). Walk BaseFeature only, and stop on
anything that is not a document object.
"""
import json
import os
import sys
import traceback

import FreeCAD

TYPES = ("App::FeaturePython", "PartDesign::Feature", "Sketcher::SketchObject")

# Properties that carry no modelling intent: shape results, caches, GUI state.
VOLATILE = {
    "Shape", "BoundBox", "Points", "Mesh", "Matrix",
    "State", "ExpressionEngine", "Label2", "Proxy", "Tag", "MustExecute",
    "__Shape", "ElementMap", "ShapeColor", "Visibility", "DisplayMode",
    "DisplayModeBody", "LineColor", "Transparency", "DiffuseColor", "Colour",
}
NUMERIC = ("Float", "Integer", "Quantity", "Distance", "Angle", "Length",
           "Percent", "Speed", "Acceleration", "Force", "Pressure", "Area",
           "Volume", "Density", "Power")
OTHER_OK = ("Bool", "String", "Enumeration", "Vector", "Position", "Direction",
            "Placement", "Rotation", "FloatList", "IntegerList", "StringList",
            "Link", "LinkList", "LinkSub", "LinkSubList", "MapMode")

# Link-ish properties that make "who uses this object?" answerable.
LINK_PROPS = ("AttachmentSupport", "Profile", "Sketch", "Base", "Tool", "Source",
              "Originals", "Mirrored", "Group", "Shape", "BaseFeature")

DATUM_TYPES = ("Part::DatumPlane", "PartDesign::Plane", "Part::DatumLine",
               "PartDesign::Line", "Part::DatumPoint", "PartDesign::Point",
               "App::Plane", "App::Line", "App::Point")

FULL = False
LIMIT = 40


def finish(code=0):
    """stdout is lost at exit in freecadcmd unless it is flushed here."""
    try:
        sys.stdout.flush()
    except Exception:
        pass
    sys.exit(code)


def short(value, limit=140):
    text = repr(value)
    return text if len(text) <= limit else text[:limit - 3] + "..."


def names(value):
    """'Sketch:Edge1, Datum' for a link / LinkSub / LinkSubList / list of them."""
    if value is None or value == [] or value == ():
        return ""
    if isinstance(value, (list, tuple)):
        # LinkSub: (object, ('Edge1',)) -- keep the subelement, it matters
        if len(value) == 2 and hasattr(value[0], "Name") and \
                isinstance(value[1], (tuple, list, str)):
            subs = value[1]
            subs = [subs] if isinstance(subs, str) else list(subs)
            subs = [s for s in subs if s]
            label = value[0].Name
            return "%s:%s" % (label, ",".join(str(s) for s in subs)) if subs else label
        parts = [names(item) for item in value]
        return ", ".join(p for p in parts if p)
    for attr in ("Name", "Label"):
        got = getattr(value, attr, None)
        if got:
            return str(got)
    text = str(value)
    return text if len(text) <= 40 else text[:37] + "..."


def is_object(value):
    """A document object, never a Base.Vector / Placement / str / None."""
    return hasattr(value, "Name") and hasattr(value, "TypeId")


def get(obj, prop, default=None):
    """getattr that survives the C++ getters raising through the default."""
    try:
        return getattr(obj, prop)
    except Exception:
        return default


def shape_report(obj):
    """(valid, solids, volume, area, bbox) -- never raises on a shape-less object."""
    shape = get(obj, "Shape")
    if shape is None:
        return None
    try:
        if shape.isNull():
            return {"null": True}
        return {"valid": bool(shape.isValid()),
                "solids": len(shape.Solids),
                "volume": round(float(shape.Volume), 3),
                "area": round(float(shape.Area), 3),
                "bbox": [round(v, 2) for v in
                         (shape.BoundBox.XLength, shape.BoundBox.YLength,
                          shape.BoundBox.ZLength)]}
    except Exception as exc:                       # a broken shape still gets listed
        return {"error": "%s: %s" % (type(exc).__name__, exc)}


def prop_report(obj):
    """Modelling properties only: what a modifier would have to change."""
    out = {}
    for prop in get(obj, "PropertiesList", []) or []:
        if prop in VOLATILE or prop.startswith("_"):
            continue
        kind = obj.getTypeIdOfProperty(prop) if hasattr(obj, "getTypeIdOfProperty") else ""
        if not any(word in kind for word in NUMERIC + OTHER_OK):
            continue
        try:
            value = getattr(obj, prop)
        except Exception:
            continue
        if isinstance(value, (int, float, bool, str)):
            out[prop] = value
        elif isinstance(value, (list, tuple)):
            if all(isinstance(v, (int, float, str, bool)) for v in value):
                out[prop] = list(value)
            else:                                   # LinkSub / LinkSubList
                out[prop] = [names(v) for v in value]
        else:
            out[prop] = str(value)
    return out


def sketch_report(sketch):
    """Geometry numbers + constraints: the real input of a sketch-driven feature."""
    geo = []
    try:
        for index in range(sketch.GeometryCount):
            item = sketch.Geometry[index]
            numbers = []
            for attr in ("X", "Y", "Z", "Radius", "AngleXU", "StartAngle",
                         "EndAngle", "MajorRadius", "MinorRadius"):
                if hasattr(item, attr):
                    try:
                        numbers.append("%s=%g" % (attr, float(getattr(item, attr))))
                    except Exception:
                        pass
            geo.append("%s %s" % (type(item).__name__, " ".join(numbers)))
    except Exception as exc:
        geo.append("ERROR %s" % exc)
    cons = []
    try:
        for con in sketch.Constraints:
            value = ""
            for attr in ("Value", "First", "Second", "Third"):
                if hasattr(con, attr):
                    got = getattr(con, attr)
                    if got not in (None, 0, 0.0, ""):
                        value += " %s=%s" % (attr, got)
            cons.append("%s%s" % (con.Type, value))
    except Exception as exc:
        cons.append("ERROR %s" % exc)
    return {"geometry_count": sketch.GeometryCount, "geometry": geo,
            "constraints": cons}


def history(body):
    """PartDesign feature chain in creation order (oldest first) + stop reason.

    Walks `BaseFeature` ONLY. `Base` is per-type (Base.Vector on a Revolution,
    LinkSub on a Fillet, a shape elsewhere) and stepping into it crashes the walk
    with `'Base.Vector' object has no attribute 'Name'`.
    """
    chain = []
    seen = set()
    obj = get(body, "Tip")
    stop = "Tip is None" if obj is None else ""
    while obj is not None:
        if not is_object(obj):
            stop = "reached a %s, not a document object" % type(obj).__name__
            break
        if obj.Name in seen:
            stop = "cycle at %s" % obj.Name
            break
        if obj.TypeId == "PartDesign::Body":
            stop = "reached the Body"
            break
        seen.add(obj.Name)
        chain.append(obj)
        nxt = get(obj, "BaseFeature")
        if not is_object(nxt):
            if isinstance(nxt, (list, tuple)):
                nxt = next((item for item in nxt if is_object(item)), None)
            else:
                nxt = None
        if nxt is None:
            stop = "BaseFeature is empty on %s (base feature)" % chain[-1].Name
        obj = nxt
    chain.reverse()
    return chain, stop


def holds_object(value):
    """True when a property value actually links a document object."""
    if is_object(value):
        return True
    if isinstance(value, (list, tuple)):
        return any(holds_object(item) for item in value)
    return False


def support_of(obj):
    """What this object hangs from: sketch/datum/feature links, with subelements.

    `Base` is reported only when it is a real link: on a Revolution / Groove /
    Helix it is a Base::Vector (a construction axis point) and printing it is
    pure noise -- and stepping into it is what used to crash the Body walk.
    """
    out = []
    for prop in ("AttachmentSupport", "Profile", "Sketch", "Base", "Tool", "Source"):
        value = get(obj, prop)
        if not holds_object(value):
            continue
        text = names(value)
        if text:
            out.append("%s=%s" % (prop, text))
    return out


def consumer_index(doc):
    """object name -> ['Sketch:AttachmentSupport', ...] built from every link prop."""
    index = {}
    for obj in doc.Objects:
        for prop in LINK_PROPS:
            # PartDesign::Body.Group is the MODEL-TREE ORDER, not a dependency:
            # counting it hides the real consumers of a datum (and makes every
            # tree member look used).
            if prop == "Group" and obj.TypeId == "PartDesign::Body":
                continue
            value = get(obj, prop)
            if value is None or value == [] or value == () or isinstance(value, (int, float, bool, str)):
                continue
            stack = [value]
            reached = set()
            while stack:
                item = stack.pop()
                if is_object(item):
                    if item.Name == obj.Name:
                        continue
                    reached.add(item.Name)
                elif isinstance(item, (list, tuple)):
                    stack.extend(item)
            for name in reached:
                index.setdefault(name, []).append("%s.%s" % (obj.Name, prop))
    return index


def expressions(doc):
    out = []
    for obj in doc.Objects:
        for entry in get(obj, "ExpressionEngine", None) or []:
            try:
                prop, expr = entry
            except Exception:
                prop, expr = str(entry), ""
            out.append((obj.Name, prop, expr))
    return out


def main():
    global FULL, LIMIT
    argv = sys.argv
    path = os.environ.get("FC_MODEL") or None
    detail = "summary"
    section = None
    out_json = None
    tokens = argv[2:]
    for token in tokens:
        if token.startswith("detail="):
            detail = token.split("=", 1)[1]
        elif token.startswith("section="):
            section = [s.strip() for s in token.split("=", 1)[1].split(",") if s.strip()]
        elif token.startswith("json="):
            value = token.split("=", 1)[1]
            out_json = True if value in ("1", "true", "yes") else value
        elif token.startswith("limit="):
            LIMIT = int(token.split("=", 1)[1])
        elif token.startswith("path="):
            path = token.split("=", 1)[1]
        elif os.path.sep in token or ":" in token:
            if path is None:
                path = token
            else:
                print("WARN: freecadcmd will ALSO open this argument as a document:"
                      " %s (importing it a second time)" % token)
    if not path:
        print("usage: freecadcmd fc_probe.py <model.FCStd> [detail=summary|full]")
        print("       [section=tally,roots,bodies,datums,expressions,anomalies,shapes]")
        print("       [json=1|<out.json>] [limit=<n>]        (or FC_MODEL=<path>)")
        finish(2)
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        print("ERROR: no such file: %s" % path)
        finish(1)
    FULL = detail == "full"
    if out_json is True:
        # %TEMP% by default: a READ-ONLY probe must not drop files into the
        # user's project folder.
        stem = os.path.splitext(os.path.basename(path))[0]
        temp = (os.environ.get("TEMP") or os.environ.get("TMP")
                or os.environ.get("TMPDIR") or ".")
        out_json = os.path.join(temp, stem + ".probe.json")
    if section is None:
        section = (["tally", "roots", "bodies", "datums", "expressions",
                    "anomalies", "shapes"] if FULL else
                   ["tally", "roots", "bodies", "datums", "anomalies"])

    version = ".".join(FreeCAD.Version()[:3])
    print("FreeCAD  : %s" % version)
    print("file     : %s (%d bytes)" % (path, os.path.getsize(path)))
    doc = FreeCAD.openDocument(path)
    doc = FreeCAD.getDocument(doc.Name)
    consumers = consumer_index(doc)
    report = {"file": path, "size": os.path.getsize(path), "freecad": version,
              "document": doc.Name, "detail": detail, "objects": {}, "bodies": [],
              "containers": [], "datums": [], "expressions": []}

    print("document : %s / label %r / %d object(s)" % (doc.Name, doc.Label, len(doc.Objects)))

    expr = expressions(doc)
    report["expressions"] = [{"object": o, "property": p, "expression": e}
                             for o, p, e in expr]
    print("expressions: %d on %d object(s)" % (len(expr), len({e[0] for e in expr})))

    # --- per-object skeleton (always collected; printed when detail=full) ------
    for obj in doc.Objects:
        entry = {"name": obj.Name, "label": get(obj, "Label"), "type": obj.TypeId,
                 "state": list(get(obj, "State", []) or []),
                 "support": support_of(obj),
                 "consumers": consumers.get(obj.Name, []),
                 "shape": shape_report(obj),
                 "expressions": [[p, e] for o, p, e in expr if o == obj.Name]}
        if FULL:
            entry["properties"] = prop_report(obj)
            if "Sketch" in obj.TypeId:
                entry["sketch"] = sketch_report(obj)
        report["objects"][obj.Name] = entry

    if "tally" in section:
        tally = {}
        for obj in doc.Objects:
            tally[obj.TypeId] = tally.get(obj.TypeId, 0) + 1
        report["type_tally"] = tally
        print("\n=== type tally (%d types) ===" % len(tally))
        for typeid in sorted(tally, key=lambda t: (-tally[t], t)):
            print("  %4d  %s" % (tally[typeid], typeid))

    if "roots" in section:
        print("\n=== containers: root objects and the Model-tree order ===")
        for obj in doc.Objects:
            group = get(obj, "Group")
            if group is None:
                continue
            if obj.TypeId not in ("App::Part", "PartDesign::Body",
                                  "App::DocumentObjectGroup", "App::FeaturePython"):
                continue
            children = [c for c in group if is_object(c)]
            entry = {"container": obj.Name, "type": obj.TypeId,
                     "label": get(obj, "Label"),
                     "children": [c.Name for c in children],
                     "tip": get(get(obj, "Tip"), "Name", None),
                     "origin": get(get(obj, "Origin"), "Name", None)}
            report["containers"].append(entry)
            print("  %-26s %-24s %r  %d child(ren)%s"
                  % (obj.Name, obj.TypeId, get(obj, "Label"), len(children),
                     ("  tip=" + entry["tip"]) if entry["tip"] else ""))
            if FULL or obj.TypeId != "PartDesign::Body":
                for index, child in enumerate(children):
                    print("      %2d %-32s %s" % (index, child.Name, child.TypeId))

    if "bodies" in section:
        print("\n=== PartDesign bodies: feature chain in CREATION order, with inputs ===")
        for body in doc.Objects:
            if body.TypeId != "PartDesign::Body":
                continue
            tip = get(body, "Tip")
            chain, stop = history(body)
            order = [c.Name for c in get(body, "Group", []) or [] if is_object(c)]
            chain_names = [c.Name for c in chain]
            report["bodies"].append({
                "body": body.Name, "tip": get(tip, "Name"),
                "chain": chain_names, "walk_stop": stop,
                "group_order": order,
                "tip_shape": shape_report(tip) if tip is not None else None})
            print("\nBODY %s  tip=%s  %d feature(s)  Group=%d"
                  % (body.Name, get(tip, "Name") or "None", len(chain), len(order)))
            if tip is not None:
                print("  tip shape: %s" % short(shape_report(tip), 200))
            if not order:
                print("  WARN: Body.Group is empty -- the tree order is not stored here")
            for index, feature in enumerate(chain):
                inputs = support_of(feature)
                print("  %2d %-34s %-26s %s" % (index, feature.Name, feature.TypeId,
                                                "  ".join(inputs)))
                if FULL:
                    for prop, value in sorted(prop_report(feature).items()):
                        print("        %-16s %s" % (prop, short(value, 110)))
            if len(chain) == 1 and stop:
                print("  walk stop: %s" % stop)

    if "datums" in section:
        print("\n=== datum planes/lines/points: global geometry + who uses them ===")
        # App::Plane/Line/Point are the 6 Origin planes + 3 axes of every Body:
        # they always exist and cannot be deleted, so they are only noise here.
        wanted = DATUM_TYPES if FULL else tuple(
            t for t in DATUM_TYPES if not t.startswith("App::"))
        for obj in doc.Objects:
            if obj.TypeId not in wanted:
                continue
            place = get(obj, "Placement")
            base = axis = angle = None
            if place is not None:
                base = [round(float(v), 4) for v in tuple(place.Base)]
                axis = [round(float(v), 4) for v in tuple(place.Rotation.Axis)]
                angle = round(float(place.Rotation.Angle) * 57.29577951308232, 3)
            entry = {"name": obj.Name, "type": obj.TypeId, "label": get(obj, "Label"),
                     "map_mode": get(obj, "MapMode"),
                     "support": ([(names(x[0]), x[1] if not isinstance(x[1], (list, tuple))
                                   else list(x[1]))
                                  for x in (get(obj, "AttachmentSupport") or [])
                                  if isinstance(x, (list, tuple)) and len(x) > 1]),
                     "global_pos": base, "global_axis": axis, "global_angle": angle,
                     "used_by": consumers.get(obj.Name, []),
                     "body": None}
            for owner in get(obj, "InList", []) or []:
                if get(owner, "TypeId") == "PartDesign::Body":
                    entry["body"] = owner.Name
                    break
            report["datums"].append(entry)
            print("  %-34s %-20s body=%-18s MapMode=%s"
                  % (obj.Name, obj.TypeId, entry["body"] or "-", entry["map_mode"]))
            if base:
                print("      global pos=%s axis=%s angle=%s deg" % (base, axis, angle))
            if entry["support"]:
                print("      support %s" % (entry["support"],))
            print("      used by %s"
                  % (", ".join(entry["used_by"][:8]) or "NOTHING -- orphan datum"))

    if "expressions" in section:
        print("\n=== expressions (VarSet-driven values overwrite a manual edit) ===")
        for obj_name, prop, expression in expr[:LIMIT]:
            print("  %-26s %-28s = %s" % (obj_name, prop, short(expression, 110)))
        if len(expr) > LIMIT:
            print("  ... %d more (raise limit=)" % (len(expr) - LIMIT))

    if "anomalies" in section:
        print("\n=== anomalies: what a cleanup/refactor would target ===")
        problems = []
        BENIGN_STATE = ("Up-to-date", "Touched", "")
        NO_ORPHAN_TYPES = ("App::Part", "PartDesign::Body", "App::Origin",
                           "App::DocumentObjectGroup", "App::VarSet",
                           "App::Plane", "App::Line", "App::Point",
                           "PartDesign::FeatureBase")
        tips = {get(get(b, "Tip"), "Name") for b in doc.Objects
                if b.TypeId == "PartDesign::Body"}
        for obj in doc.Objects:
            state = [s for s in get(obj, "State", []) or [] if s not in BENIGN_STATE]
            if state:
                problems.append("%-34s state %s" % (obj.Name, state))
            users = consumers.get(obj.Name, [])
            if not users and obj.TypeId not in NO_ORPHAN_TYPES and obj.Name not in tips:
                problems.append("%-34s %-26s NO CONSUMER (orphan)"
                                % (obj.Name, obj.TypeId))
        for body in doc.Objects:
            if body.TypeId != "PartDesign::Body":
                continue
            group = [c for c in get(body, "Group", []) or [] if is_object(c)]
            order = [c.Name for c in group]
            chain, _stop = history(body)
            chain_names = [c.Name for c in chain]
            expected = [n for n in chain_names if n in order]
            actual = [n for n in order if n in chain_names]
            if actual != expected:
                problems.append("%-34s Group order != feature order (tree is tangled)"
                                % body.Name)
                report.setdefault("tangled_bodies", []).append(
                    {"body": body.Name, "group_order": order, "chain": chain_names})
        print("  %s" % ("\n  ".join(problems) if problems else "none"))

    if "shapes" in section:
        print("\n=== shapes: volume / area / solid count per object ===")
        shown = 0
        for obj in doc.Objects:
            entry = report["objects"][obj.Name]["shape"]
            if not entry or entry.get("null") or entry.get("error"):
                continue
            if shown >= LIMIT:
                print("  ... more (raise limit=)")
                break
            print("  %-34s vol=%-14.3f area=%-12.3f solids=%d"
                  % (obj.Name, entry["volume"], entry["area"], entry["solids"]))
            shown += 1

    hidden = [o.Name for o in doc.Objects
              if get(o, "ViewObject") is not None
              and not get(get(o, "ViewObject"), "Visibility", True)]
    if not any(get(o, "ViewObject") is not None for o in doc.Objects):
        print("\nGUI state: unavailable -- the file was opened headless "
              "(a headless save also DROPS GuiDocument.xml)")
    elif hidden:
        print("\ninvisible (from the saved GUI state): %s" % ", ".join(hidden[:20]))

    if out_json:
        report["consumers"] = consumers
        with open(out_json, "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=1, default=str)
        print("\nJSON: %s (%d bytes)" % (out_json, os.path.getsize(out_json)))
    finish(0)


try:
    main()
except SystemExit:
    raise
except Exception:
    # Without this the traceback is LOST: freecadcmd prints one line and re-runs
    # the script. Always prove the failure explicitly.
    print("TRACEBACK (fc_probe.py failed):")
    traceback.print_exc(file=sys.stdout)
    finish(3)
