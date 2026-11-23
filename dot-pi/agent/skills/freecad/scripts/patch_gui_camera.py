"""Patch the saved camera of an .FCStd without re-saving the document.

    python patch_gui_camera.py <file.FCStd> <camera.txt> [--dry-run]

Why: FreeCAD restores the <Camera settings="..."> block of GuiDocument.xml verbatim, and a
camera saved while the 3D view held nothing (or while zoomed into a detail) reopens as a
blank or over-zoomed view. For a document you must NOT re-save through the GUI (a big
reference file, or a file whose equations are at risk), rewriting only that one attribute is
the surgical fix: geometry, expressions and view-provider state are left byte-identical.

<camera.txt> holds the Inventor string exactly as `Gui.activeView().getCamera()` returns it
(what a `viewIsometric()` + `fitAll()` on a scene that really contains the parts produces).

FreeCAD must be closed: it keeps a Windows handle on the file (a rewrite fails with
PermissionError WinError 5, misleadingly reported as "read-only").
"""
import os
import re
import shutil
import sys
import zipfile

if len(sys.argv) < 3:
    raise SystemExit(__doc__)

target, camfile = sys.argv[1], sys.argv[2]
dry = "--dry-run" in sys.argv

cam = open(camfile, encoding="utf-8").read()
cam = cam.strip()
if not cam.startswith("#Inventor") or "OrthographicCamera" not in cam:
    raise SystemExit("patch_gui_camera: %s does not look like an Inventor camera" % camfile)
if not cam.endswith("\n"):
    cam += "\n"
value = cam.replace("&", "&amp;").replace('"', "&quot;").replace("\n", "&#10;")

with zipfile.ZipFile(target) as z:
    entries = [(i, z.read(i.filename)) for i in z.infolist()]
names = [i.filename for i, _ in entries]
if "GuiDocument.xml" not in names:
    raise SystemExit("patch_gui_camera: %s has no GuiDocument.xml" % target)
idx = names.index("GuiDocument.xml")
gx = entries[idx][1].decode("utf-8")

old = re.search(r'<Camera settings="[^"]*"', gx)
print("existing camera:", "yes" if old else "no")
if old and not dry:
    gx = gx.replace(old.group(0), '<Camera settings="%s"' % value)
elif not old and not dry:
    gx = gx.replace("</Document>", '  <Camera settings="%s"/>\n</Document>' % value)
if dry:
    print("would write camera:\n" + cam)
    raise SystemExit(0)

entries[idx] = (entries[idx][0], gx.encode("utf-8"))

bak = target + ".bak_campatch"
if not os.path.exists(bak):
    shutil.copy2(target, bak)
tmp = target + ".tmpzip"
with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as out:
    for info, data in entries:
        out.writestr(info, data)
os.replace(tmp, target)
print("patched %s (%d entries, backup %s)" % (target, len(entries), os.path.basename(bak)))
