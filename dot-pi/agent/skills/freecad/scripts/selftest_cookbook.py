"""Verify every API claim made in the freecad skill's cookbook, headless."""
import os
import sys
import tempfile

import FreeCAD
import Part

try:
    import Sketcher
except Exception as exc:                     # pragma: no cover
    print("no Sketcher:", exc)

results = []


def ok(label, condition, detail=""):
    results.append((label, bool(condition), detail))


doc = FreeCAD.newDocument("cookbook_probe")

# --- Part primitives + boolean ---
box = doc.addObject("Part::Box", "Base")
box.Length, box.Width, box.Height = 120, 80, 10
cyl = doc.addObject("Part::Cylinder", "Bore")
cyl.Radius, cyl.Height = 5, 40
cyl.Placement.Base = FreeCAD.Vector(30, 20, -10)
cut = doc.addObject("Part::Cut", "PlateWithBore")
cut.Base, cut.Tool = box, cyl
doc.recompute()
ok("Part::Cut volume", abs(cut.Shape.Volume - (96000 - 3.141592653589793 * 25 * 10)) < 1,
   cut.Shape.Volume)

# --- Part.makePolygon / Face / extrude ---
wire = Part.makePolygon([FreeCAD.Vector(0, 0, 0), FreeCAD.Vector(50, 0, 0),
                         FreeCAD.Vector(50, 30, 0), FreeCAD.Vector(0, 0, 0)])
solid = Part.Face(wire).extrude(FreeCAD.Vector(0, 0, 8))
feature = doc.addObject("Part::Feature", "Extrusion")
feature.Shape = solid
ok("extrude volume", abs(feature.Shape.Volume - 6000) < 1, feature.Shape.Volume)

# --- PartDesign body / origin / sketch / pad ---
body = doc.addObject("PartDesign::Body", "Body")
names = [o.Name for o in body.Origin.OriginFeatures]
ok("OriginFeatures", len(names) >= 7 and names[3].endswith("XY_Plane"), names)
sketch = body.newObject("Sketcher::SketchObject", "SketchPlate")
sketch.AttachmentSupport = [(body.Origin.OriginFeatures[3], "")]
sketch.MapMode = "FlatFace"
pts = [FreeCAD.Vector(0, 0, 0), FreeCAD.Vector(120, 0, 0),
       FreeCAD.Vector(120, 80, 0), FreeCAD.Vector(0, 80, 0)]
for i in range(4):
    sketch.addGeometry(Part.LineSegment(pts[i], pts[(i + 1) % 4]), False)
for i in range(4):
    sketch.addConstraint(Sketcher.Constraint("Coincident", i, 2, (i + 1) % 4, 1))
pad = body.newObject("PartDesign::Pad", "Pad")
ok("Pad.Profile exists", hasattr(pad, "Profile"), [p for p in pad.PropertiesList
                                                   if "rofile" in p or "ketch" in p])
pad.Profile = sketch
pad.Length = 10.0
doc.recompute()
ok("Pad volume", abs(body.Tip.Shape.Volume - 96000) < 1, body.Tip.Shape.Volume)

# --- Hole takes centres from the sketch, diameter from the feature ---
# Attach the hole sketch to the XY origin plane lifted to the TOP face and use
# DepthType="ThroughAll": attaching it to `pad.Face1` produced a VALID Hole of
# the right diameter that removed nothing at all (silent no-op, measured).
holes_sketch = body.newObject("Sketcher::SketchObject", "SketchHoles")
holes_sketch.AttachmentSupport = [(body.Origin.OriginFeatures[3], "")]
holes_sketch.MapMode = "FlatFace"
holes_sketch.AttachmentOffset = FreeCAD.Placement(FreeCAD.Vector(0, 0, 12),
                                                 FreeCAD.Rotation())
for x, y in ((20, 20), (100, 20), (20, 60), (100, 60)):
    holes_sketch.addGeometry(Part.Circle(FreeCAD.Vector(x, y, 0),
                                        FreeCAD.Vector(0, 0, 1), 3.0), False)
hole = body.newObject("PartDesign::Hole", "Hole")
hole.Profile = holes_sketch
hole.Diameter = "6.0 mm"
hole.DepthType = "ThroughAll"
doc.recompute()
volume_before = body.Tip.Shape.Volume
ok("Hole d6 cuts", abs(volume_before - (96000 - 4 * 3.141592653589793 * 9 * 10)) < 1,
   volume_before)
hole.Diameter = "8.0 mm"
doc.recompute()
expected = 96000 - 4 * 3.141592653589793 * 16 * 10
ok("Hole.Diameter drives the cut", abs(body.Tip.Shape.Volume - expected) < 1,
   (volume_before, body.Tip.Shape.Volume, expected))

# --- Part::Mirroring of a finished shape ---
mirror = doc.addObject("Part::Mirroring", "MirrorX")
ok("Mirroring props", all(hasattr(mirror, p) for p in ("Source", "Base", "Normal")),
   mirror.PropertiesList)
mirror.Source = body
mirror.Base, mirror.Normal = FreeCAD.Vector(0, 0, 0), FreeCAD.Vector(1, 0, 0)
doc.recompute()
ok("Mirroring volume", abs(mirror.Shape.Volume - body.Tip.Shape.Volume) < 1,
   mirror.Shape.Volume)

# --- LinearPattern property names ---
lin = body.newObject("PartDesign::LinearPattern", "LinearPattern")
props = [p for p in lin.PropertiesList]
ok("LinearPattern props", all(p in props for p in ("Originals", "Direction",
                                                  "Occurrences", "Length")), props)

# --- VarSet + expression ---
vset = doc.addObject("App::VarSet", "Params")
prop = vset.addProperty("App::PropertyLength", "PlateThickness", "Params", "t")
prop.PlateThickness = 10.0
pad.setExpression("Length", "Params.PlateThickness")
ok("expression registered", pad.ExpressionEngine == [("Length", "Params.PlateThickness")],
   pad.ExpressionEngine)
vset.PlateThickness = 12.0
doc.recompute()
ok("VarSet drives the pad", abs(pad.Length.Value - 12.0) < 1e-9, pad.Length)
doc.recompute()

# --- sketch editing API ---
sketch.setConstruction(0, True)
ok("setConstruction", sketch.getConstruction(0) is True, sketch.getConstruction(0))
count = sketch.GeometryCount
sketch.delGeometry(3)
ok("delGeometry", sketch.GeometryCount == count - 1, sketch.GeometryCount)
ok("constraints readable", hasattr(sketch.Constraints[0], "Type"),
   sketch.Constraints[0].Type)

# --- export ---
step = os.path.join(tempfile.gettempdir(), "cookbook_probe.step")
stl = os.path.join(tempfile.gettempdir(), "cookbook_probe.stl")
Part.export([cut], step)
import Mesh
Mesh.export([cut], stl)
ok("Part.export STEP writes", os.path.getsize(step) > 1000, os.path.getsize(step))
ok("Mesh.export STL writes", os.path.getsize(stl) > 100, os.path.getsize(stl))

# --- shape interrogation ---
s = body.Tip.Shape
ok("isValid", s.isValid() is True, s.isValid())
d = s.distToShape(Part.Vertex(FreeCAD.Vector(0, 0, 100)))
ok("distToShape(Vertex)", isinstance(d[0], float), d[0])

# --- fc_probe.history(): the Body walk must survive a Revolution ------------
# Regression for the defect that cost a whole round on 2026-11-09: `Base` is a
# Base::Vector on a Revolution, so a walk that falls back to it dies with
# "'Base.Vector' object has no attribute 'Name'" on ANY turned part.
import importlib.util

probe_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fc_probe.py")
spec = importlib.util.spec_from_file_location("fc_probe_mod", probe_path)
probe = importlib.util.module_from_spec(spec)
_saved = sys.argv
sys.argv = ["freecadcmd.exe", "fc_probe.py"]      # len < 3 -> usage + SystemExit
try:
    spec.loader.exec_module(probe)
except SystemExit:
    pass
finally:
    sys.argv = _saved
ok("probe.is_object(Vector) is False", probe.is_object(FreeCAD.Vector(1, 2, 3)) is False,
   FreeCAD.Vector(1, 2, 3))
ok("probe.holds_object(Vector) is False", probe.holds_object(FreeCAD.Vector(1, 2, 3)) is False)
ok("probe.holds_object(LinkSub)", probe.holds_object([(pad, ("Edge1",))]) is True)

rev_sketch = body.newObject("Sketcher::SketchObject", "SketchRev")
rev_sketch.AttachmentSupport = [(body.Origin.OriginFeatures[3], "")]
rev_sketch.MapMode = "FlatFace"
rev_pts = [FreeCAD.Vector(12, 0, 0), FreeCAD.Vector(20, 0, 0),
           FreeCAD.Vector(20, 6, 0), FreeCAD.Vector(12, 6, 0)]
for i in range(4):
    rev_sketch.addGeometry(Part.LineSegment(rev_pts[i], rev_pts[(i + 1) % 4]), False)
for i in range(4):
    rev_sketch.addConstraint(Sketcher.Constraint("Coincident", i, 2, (i + 1) % 4, 1))
revolution = body.newObject("PartDesign::Revolution", "Revolution")
revolution.Profile = rev_sketch
revolution.ReferenceAxis = (rev_sketch, ["H_Axis"])
doc.recompute()
base_kind = type(getattr(revolution, "Base", None)).__name__
ok("Revolution.Base is a Base::Vector (the trap)", base_kind == "Vector", base_kind)
chain, stop = probe.history(body)
chain_names = [o.Name for o in chain]
ok("history() walks past the Vector root", "Revolution" in chain_names
   or "Pad" in chain_names, (chain_names, stop))
ok("history() reaches the Pad", "Pad" in chain_names, (chain_names, stop))
ok("history() order starts at the base feature", chain_names[:1] == ["Pad"], chain_names[:3])

failed = [item for item in results if not item[1]]
for label, good, detail in results:
    print("%-32s %s  %s" % (label, "PASS" if good else "FAIL", detail if not good else ""))
print("\n%d checks, %d failed" % (len(results), len(failed)))
sys.stdout.flush()
sys.exit(1 if failed else 0)
