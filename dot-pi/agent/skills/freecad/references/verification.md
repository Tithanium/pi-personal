# Proving a FreeCAD change

Four rungs, cheapest first. Each one catches a different class of failure, and a
green rung never excuses skipping the next.

## Rung 1 — geometry invariants

```python
doc.recompute()
assert all(not o.State for o in doc.Objects), [(o.Name, list(o.State)) for o in doc.Objects]
shape = body.Tip.Shape
assert shape.isValid() and len(shape.Solids) == 1
```

Then a **closed-form** volume delta, computed from the intended change and not
from FreeCAD:

| edit | expected Δvolume |
|---|---|
| circle radius r1 → r2, extruded h | `π(r2² − r1²)·h` |
| depth d1 → d2 of a face A | `A·(d2 − d1)` |
| n holes d1 → d2 through thickness t | `n·π/4·(d2² − d1²)·t` |
| fillet radius change | not closed-form — compare against a reference model instead |

Tolerance: 1e-6 relative for an untouched rebuild, a few mm³ for a rebuild that
re-tessellates. Never "it looks bigger".

Also assert what must **not** change: object count, object names, and the file's
SHA256 when the operation is read-only.

## Rung 2 — parameter-signature diff

`scripts/fc_diff.py` compares two `.FCStd` files by an input-side signature per
object — modelling properties, sketch constraints, sketch geometry numbers,
attachment offsets — and deliberately ignores `Shape`, `Volume`, `Area`,
`BoundBox`. Exit 0 identical, 1 different; `verbose=1` shows old → new.

Design rules that make such a judge trustworthy (each one earned by a false
result):

- **include the driving parameter.** A signature that omitted
  `App::PropertyLength` reported `IDENTICAL` for a real 6 mm → 8 mm pocket edit;
- **compare objects, not property counts.** `Hole.Diameter` also moves
  `ThreadDiameter` (two deltas, one feature), and a mirror plane's auto-sized
  `Length`/`Width` move because of an unrelated edit;
- **the changed object may be the sketch**, not the feature, when geometry rather
  than a property was edited (`changed == ['SketchBoss']` for a radius edit);
- **one document open at a time.** Two copies of the same model share the internal
  document name; opening the second while the first is open handed back the first
  and the diff compared a file with itself;
- **prove it can fail.** Run the judge on the unmodified copy (must be identical)
  and on a deliberately wrong edit (must report the wrong feature). A judge that
  has never printed `DIFFERENT` is a rubber stamp.

## Rung 3 — visual evidence

The question an image must answer is narrow and answerable: *does the marked
feature read as that feature, from an angle a human could point at?* Practical
rules:

- one image per feature, plus a second angle (or wireframe / x-ray pass) for
  anything buried — a fill on a cavity's mouth cap shows the location, never the
  depth;
- assert structurally what a viewer needs, not aesthetics: every drawn label is a
  bare number, no feature names leaked into the scene, the whole part projects
  inside the frame, ink coverage above a floor, minimum label spacing;
- keep a **negative control** for the drawing code: strip the code under test from
  a copy, run the same check, watch it fail;
- state per-feature residuals in the evidence document instead of claiming
  uniform quality (mirror, pattern, small pad, buried pocket are the families that
  usually defeat a single image).

## Rung 4 — independent review

The step that actually finds defects: someone who did **not** write the drawing
code, given only the images and a short numbered list of what to look for, with
the instruction **not** to run the shoot/check scripts (otherwise they rewrite the
evidence they are judging). Ask for a plain verdict and per-case
SUFFICIENT / PARTIAL / INSUFFICIENT.

Two hard lessons from this project:

- assertion counts are not quality — a 556-assertion suite passed while two
  anchors were visibly wrong, and a later 431-assertion suite coexisted with
  "4 of 19 images good enough to show a colleague";
- a self-written `INDEX.md`/README describing the screenshots is **not**
  evidence: derive every row from the produced pixels (or assert it in the
  shooter), because intent drifts from output silently.

## Harness hygiene (mostly learned from false PASSes)

- **Purge `sys.modules`** for your own modules before re-execing a script in a
  long-lived GUI process — a stale module makes the check validate the pre-fix
  code and print PASS;
- a check written **before** an enumeration/filter fix silently tests stale
  output: re-run it after the fix, never inherit the earlier PASS;
- compute measurements at the **resolution of the file that ships** — pixel counts
  taken on a resampled copy were exactly 4× off, which made a shipped threshold
  impossible to have enforced;
- state units for every published number (px, bbox area, filled percent);
- framing must not depend on the window size: FreeCAD's default camera is
  perspective and a view wider than the render frame crops the sides (measured
  10 % overflow at 1536×1131, 85 % on a maximised window), so a shooter must
  either match the aspect or zoom out by the measured overshoot;
- PNG bytes are not reproducible across runs; compare measurements, not hashes;
- hash the artifact and the model **before and after** a check whose promise is
  "nothing was modified", and assert equality of both.
