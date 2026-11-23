# Refactor an existing tree — merge datums, regroup operations

For requests like *"delete the reference planes that superimpose and reference
everything on the one you keep"* or *"regroup the operations piece by piece, the
order isn't logical"*. The deliverable here is the **opposite** of a modelling
edit: the geometry must not move, and the tree must change. Measure the two
separately.

## The judge (the mirror image of `fc_diff.py`)

`fc_diff.py` compares *input-side* signatures — useless for a refactor, where the
inputs change by design. Use a **shape signature** per object (volume, area, solid
count, bbox) before/after, and validate the judge first, on the untouched file:

- two reads of the same document → 0 delta;
- a bare `doc.recompute()` → 0 delta;
- an independent reload of the same file → 0 delta.

Measured on the 178-object / 6-Body reference part: all three are 0. If the
control drifts, the judge is noise, not evidence (negative-control rule, §7 of
`SKILL.md`).

## 1. Find the candidates — `fc_probe.py`, not a bespoke script

```powershell
& "$fc\freecadcmd.exe" "$sk\scripts\fc_probe.py" "<model>.FCStd" "section=datums,anomalies,tally"
```

- `section=datums` prints each datum plane with its **consumers**
  (`used by Sketch034.AttachmentSupport, Sketch038.AttachmentSupport`).
  `used by NOTHING -- orphan datum` is a deletion candidate that needs **no**
  re-pointing at all — check it first, it is the free win.
- `section=anomalies` adds the orphan sketches (a sketch no feature consumes) and
  the Bodies whose `Group` order disagrees with the feature order (`tree is
  tangled`) — the machine-checkable form of "the order isn't logical".
- A plane consumed only by sketches of *another* Body is **not** redundant: a
  PartDesign sketch can only attach inside its own Body. Per-Body is the only
  mechanical criterion; say so in the report instead of "fixing" it.
- `App::Plane` / `App::Line` / `App::Point` are each Body's `Origin` geometry
  (7 Origins × 3 planes = 21 in the reference part): never in the candidate list,
  they cannot be deleted.

## 2. Merge a duplicate pair — re-point, then delete

```python
keep = doc.getObject("E_Dtm_Base_encastrement")
drop = doc.getObject("E_Dtm_Reference_encastrement")
for sk in doc.Objects:
    if not sk.TypeId.startswith("Sketcher::"):
        continue
    for item in (getattr(sk, "AttachmentSupport", None) or []):
        if getattr(item[0], "Name", "") == drop.Name:
            sk.AttachmentSupport = [(keep, item[1])]     # reuse the subelement verbatim
doc.recompute()                                          # judge HERE, before deleting
doc.removeObject(drop.Name)
```

- `item[1]` is a subelement tuple — `('',)` for a datum plane, `('Edge1',)` for a
  solid reference. Reuse the object's own value; do not invent one.
- Deleting a datum with zero consumers cannot break a chain; assert afterwards
  that no object carries a non-`Up-to-date` `State`.
- **The drift trap.** Two datum planes with an *identical* `Placement` are not
  interchangeable at the solver level. Measured: re-pointing a mid-chain pocket's
  sketch (`Sketch037`) gave 0 delta, but re-pointing the sketch of the Body's
  **first** feature (`Sketch011`) re-solved the base profile and drifted the piece
  by 0.016 mm³ on 49 781.921 mm³ (3·10⁻⁷ relative), inherited by every downstream
  feature. → decide a tolerance before you start (1·10⁻⁶ relative volume is enough
  to catch a real move), keep the datum the base sketch already uses when you can,
  and **report the measured delta** rather than claiming bit-identity.

## 3. Regroup the tree — `body.Group` *is* the Model-tree order

```python
new, emitted = [], set()
for feature in chain:                    # fc_probe's creation order: Tip -> BaseFeature
    for dep in consumed_objects(feature):  # its sketches + their datum planes
        if dep.Name not in emitted:
            new.append(dep)
            emitted.add(dep.Name)
    new.append(feature)
body.Group = new                          # same members, new order
```

Verified on the reference part (FreeCAD 1.1.4): the assignment keeps the
membership, the `Tip` and the `Origin`, produces **0** shape delta across all 166
shaped objects, **persists** through `save()` + reopen, and leaves nothing
`Invalid`. The feature history is carried by `BaseFeature` links, so reordering
`Group` is a pure display operation — which is exactly what "regroup the
operations" means in FreeCAD terms.

Put each feature immediately **after** the sketches and datum planes it consumes.
The tangled order a user complains about is literally stored as
`feature, datum, sketch(next feature), feature, …`: the inputs of feature *N+1*
sit after feature *N*.

Two things not to chase: `doc.Objects` (document order) has no supported reorder
API in 1.1.4, and object `Name`s are immutable (api-traps 4) — a cleanup never
renames, it re-orders and deletes.

## 4. Prove it, in this order

1. per-object shape signature identical within the tolerance you declared —
   nothing else (assertion count, "it ran", a green probe) is proof;
2. `set(body.Group)` unchanged, `body.Tip` unchanged, every `State` benign;
3. expression count unchanged — after the save, count `<Expression` inside the
   archive (`references/mcp-visible-end-state.md`); a cleanup must not eat one
   equation;
4. the file reopens in `freecad.exe` with the new tree order and a non-blank 3D
   view (desktop screenshot).

Steps 1–3 run headless; step 4 needs the GUI. **Save from the GUI process**
(MCP `execute_code` or a bridged GUI script): a `freecadcmd` save silently drops
`GuiDocument.xml`, and the "cleanup" would ship a file that opens with everything
invisible — see §4 and `references/mcp-visible-end-state.md`.
