# FreeCAD Python API cookbook (1.1.4)

Short, runnable shapes for the things that come up constantly. Every snippet is
for the **GUI or headless** process alike unless stated. Nothing here saves a
file — see SKILL.md §4 for that decision.

Units: lengths **mm**, volumes **mm³**, angles **degrees** in
`FreeCAD.Rotation(axis, deg)`; a `Vector` argument is `App.Vector(x, y, z)`.

## Document lifecycle

```python
import FreeCAD, Part
doc = FreeCAD.newDocument("MyDoc")          # or FreeCAD.openDocument(path)
doc = FreeCAD.getDocument(doc.Name)         # the object, not a name
doc.recompute()
FreeCAD.closeDocument(doc.Name)             # frees the internal doc name
```

Opening a file whose **internal** document name is already open gives a
`_<name>` duplicate, and in the worst case hands back the already-open document
(so a diff compares a file with itself). Close before opening the next copy.

## Part workbench — primitives and booleans

```python
import Part
box = doc.addObject("Part::Box", "Base");   box.Length, box.Width, box.Height = 120, 80, 10
cyl = doc.addObject("Part::Cylinder", "Bore"); cyl.Radius, cyl.Height = 5, 40
cyl.Placement.Base = App.Vector(30, 20, -10)
cut = doc.addObject("Part::Cut", "PlateWithBore"); cut.Base, cut.Tool = box, cyl
doc.recompute()
print(cut.Shape.Volume, cut.Shape.BoundBox)
```

Direct OCC geometry when the parametric objects are in the way:

```python
wire = Part.makePolygon([App.Vector(0,0,0), App.Vector(50,0,0),
                         App.Vector(50,30,0), App.Vector(0,0,0)])
face = Part.Face(wire)
solid = face.extrude(App.Vector(0, 0, 8))
part = doc.addObject("Part::Feature", "Extrusion"); part.Shape = solid
```

`Part::Feature.Shape = <shape>` is always available; it is also the escape hatch
when a PartDesign chain refuses to rebuild.

## PartDesign — one body per piece

```python
body = doc.addObject("PartDesign::Body", "Body")
sketch = body.newObject("Sketcher::SketchObject", "SketchPlate")
sketch.AttachmentSupport = [(body.Origin.OriginFeatures[3], "")]   # XY_Plane
sketch.MapMode = "FlatFace"
# rectangle drawn with explicit coordinates (no dimensional constraint needed)
pts = [App.Vector(0,0,0), App.Vector(120,0,0), App.Vector(120,80,0), App.Vector(0,80,0)]
for i in range(4):
    sketch.addGeometry(Part.LineSegment(pts[i], pts[(i+1) % 4]), False)
for i in range(4):                                  # close the loop with coincidences
    sketch.addConstraint(Sketcher.Constraint("Coincident", i, 2, (i+1) % 4, 1))
pad = body.newObject("PartDesign::Pad", "Pad"); pad.Profile = sketch
pad.Length = 10.0
doc.recompute()
print(body.Tip.Shape.Volume)                        # 96000 mm^3 for 120x80x10
```

Rules that save rebuilds:

- `pad.Profile` / `pocket.Profile` in 1.1.x (the older `Sketch` property is gone
  or a read-only alias — check with `hasattr`);
- Subtractive features (`Pocket`, `Hole`, `Groove`) need the result of the
  previous feature to exist before they can cut;
- `Length` + `Type` (`"Length"`, `"ThroughAll"`, `"UpToFace"`) is what drives a
  pocket — `Length2`/`Type2` matter only for `Midplane`/two-side modes;
- a `Hole` takes its **centres** from the sketch and everything else from its own
  properties (`Diameter`, `DepthType`, `Threaded`);
- fillet/chamfer operate on `Base` edges: `fillet.Base = (feature, ["Edge1"])`.

A `Hole` attached to a **face of the previous pad** was measured to produce a
*valid* feature of the right diameter that removed **nothing at all** — a silent
no-op, no exception, volume unchanged. Attach the hole sketch to the origin plane
lifted to the top face, drill `ThroughAll`, and assert the volume delta:

```python
holes = body.newObject("Sketcher::SketchObject", "SketchHoles")
holes.AttachmentSupport = [(body.Origin.OriginFeatures[3], "")]   # XY_Plane
holes.MapMode = "FlatFace"
holes.AttachmentOffset = FreeCAD.Placement(FreeCAD.Vector(0, 0, 10),
                                           FreeCAD.Rotation())     # top face
for x, y in ((20, 20), (100, 20), (20, 60), (100, 60)):
    holes.addGeometry(Part.Circle(FreeCAD.Vector(x, y, 0),
                                  FreeCAD.Vector(0, 0, 1), 3.0), False)
hole = body.newObject("PartDesign::Hole", "Hole")
hole.Profile = holes
hole.Diameter = "6.0 mm"
hole.DepthType = "ThroughAll"
doc.recompute()
print(body.Tip.Shape.Volume)     # 96000 - 4*pi*3^2*10 = 94869.03 mm^3 -- assert it!
```

## Expressions and a VarSet

```python
vset = doc.addObject("App::VarSet", "Params")
vset.addProperty("App::PropertyLength", "PlateThickness", "Params", "t").PlateThickness = 10.0
pad.setExpression("Length", "Params.PlateThickness")
print(doc.getObject("Pad").ExpressionEngine)     # [('Length', 'Params.PlateThickness')]
```

Equations resolve the VarSet through its **Label**, so relabelling a referenced
VarSet silently breaks every equation and leaves objects `Invalid`. Edit the
VarSet, never the feature, when an expression drives it.

## Mirroring and patterns

```python
# mirror a FINISHED shape: PartDesign::Mirrored from Python mirrors the tools in
# `Originals`, and with an empty list (what the GUI means) it returns a null shape
mirror = doc.addObject("Part::Mirroring", "MirrorX")
mirror.Source = body
mirror.Base, mirror.Normal = App.Vector(0, 0, 0), App.Vector(1, 0, 0)

lin = body.newObject("PartDesign::LinearPattern", "LinearPattern")
lin.Originals = [pocket]            # features, not sketches
lin.Direction = (sketch, ["H_Axis"]) # or (origin feature, ["Z_Axis"])
lin.Occurrences, lin.Length = 3, 30.0   # `Length` is the extent; the `Spacing`
                                        # list re-keys by document order
```

## Sketch editing

```python
sketch.GeometryCount                 # number of elements
sketch.Geometry[i]                   # the element (LineSegment, Circle, ArcOfCircle, ...)
sketch.Constraints[j]                # .Type, .Value, .First, .Second, .Third
sketch.setConstruction(i, True)      # NOT toggleConstruction in a loop (no-op)
sketch.delGeometry(0)                # unconstrained geometry only
sketch.addGeometry(Part.Circle(App.Vector(0,0,0), App.Vector(0,0,1), 15.0), False)
sketch.solve()                       # before recompute(), for constraint changes
```

A sketch built from explicit coordinates carries **no dimensional constraints**:
read the geometry numbers, not just the constraints, when you need to know what
drives it.

## Export

```python
Part.export([obj], "part.step")      # STEP / IGES / BREP (Part formats)
Mesh.export([obj], "part.stl")       # STL (also accepts an App::Part)
obj.Shape.exportStep("part.step")    # single shape
```

`Part.export([obj], "x.stl")` writes nothing. `Mesh.export` with an `App::Part`
can drop one object of each "piece + Part::Mirroring" pair — export the bodies.

## FEM (CalculiX)

The `Fem` package builds analyses from Python (`Fem::AnalysisPython`,
`Fem::MaterialCommon`, `Fem::FemMeshGmsh`, constraints), but the solver run and
the result figures need the GUI. For a quick stress sanity check on a simple
part, prefer the MCP tool `mcp__freecad__run_fem_analysis` (see
`mcp-workflow.md`)
— it needs a mesh with several elements across the thickness, or bending stress
comes out far too low.

## Shape interrogation (used by every check)

```python
s = obj.Shape
s.isValid(), s.isClosed(), len(s.Solids), len(s.Faces), len(s.Edges)
s.Volume, s.Area, s.BoundBox          # .XLength/.YLength/.ZLength, .Center
s.CenterOfMass                        # Part::Compound has none in 1.1.4
s.distToShape(Part.Vertex(p))         # (distance, ((on_shape, on_vertex), ...))
s.distToShape(other_shape)
s.common(o2), s.cut(o2), s.fuse(o2)   # OCC booleans between shapes
```

`Part.Point` has no `distToShape` in 1.1.4 — wrap a point in `Part.Vertex`.

## External geometry in a sketch

A sketch has **no** `Support` (use `AttachmentSupport`) and its `ExternalGeo` list
always carries **two permanent entries** (the sketch's own axes), so "remove all
external geometry" is not `delExternal(0)` over the whole list:

```python
while len(sketch.ExternalGeometry) > 2:      # keep the 2 axis entries
    sketch.delExternal(0)
sketch.addExternal("Base", "Edge1")           # object name + sub-element name
```

- re-add by **element name** (`'Edge1'`, `'Vertex3'`), never by a negative
  `geoId` — a wrong index silently misplaces the geometry (measured: +310 mm³);
- an edge that lies **on** the sketch plane cannot be projected: `ValueError: Not
  able to add external shape element Edge2`. Fall back to the referenced object's
  own element-map name and then *prove* the projection is the intended one by
  comparing the resulting sketch geometry;
- external geometry points at a **document + object name**, so it breaks when a
  document is renamed or copied (`copyObject` leaves it naming the source
  document).

## Cloning / rebuilding a feature chain — the hardest operation in FreeCAD

Measured on a 26-feature carrier body, cloning feature by feature across
documents failed in four different ways before finally giving up:

| what was tried | what happened |
|---|---|
| re-assign `new.Profile = src.Profile` in the target document | `Profile` does not re-resolve across documents (the resolver returns nothing / the link points at the source) |
| pick faces/edges by a geometric criterion to rebuild fillets | `RuntimeError: no 5 deg face found` — the criterion matched in the source, not after one upstream change |
| move an existing feature into a new body | `RuntimeError: Object can only be in a single GeoFeatureGroup` |
| finish the chain anyway | `RuntimeError: shape is invalid`, `ValueError: Null shape` from the next boolean |

The two orders that do work, in order of robustness:

1. **Rebuild from the sketches and parameters** (best). Copy the sketch, re-attach
   it, re-create Pad/Pocket/Hole with the *numbers* read from the source feature
   (`Length`, `Type`, `Diameter`, `Angle`), and compare the volume after every
   step against the source feature's volume. Robust to topology changes because
   nothing references a face of a previous feature.
2. **Copy the whole subtree** with `doc2.copyObject(src_obj)` and repair it: the
   geometry, constraints, expressions and internal name survive, but
   `AttachmentSupport` is dropped and external geometry still names the **source**
   document. Re-attach, recompute, `isValid()`, then compare volumes.

Both need the same gate after every feature, not only at the end:

```python
assert not feat.Shape.isNull(), feat.Name
assert feat.Shape.isValid() and len(feat.Shape.Solids) >= 1, feat.Name
print(feat.Name, round(feat.Shape.Volume, 3))
```

A chain that only fails at feature 24 has already cost the whole rebuild — fail
early with the feature's name in the message.

## Is this cookbook still true?

`scripts/selftest_cookbook.py` builds a model from these snippets and checks the
numbers against closed-form values (19 assertions, 0 failed on 1.1.4):

```powershell
& "$fc\freecadcmd.exe" "<this skill>\scripts\selftest_cookbook.py"
```

Run it after any FreeCAD upgrade — an API rename shows up here in seconds.
