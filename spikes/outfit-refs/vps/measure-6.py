#!/usr/bin/env python3
"""Test 6: every new image next to its pair of test 5 (or reference A of test 4) → sheets, faces-table.txt.
  python3 -I vps/measure-6.py <unpacked test 6> <unpacked test 5> <yunet.onnx> <sface.onnx> <out dir>
Face and texture code is measure-5.py itself (its part before the sheets), so the numbers are comparable."""
import json, os, sys
new, old, yunet, sface, out = sys.argv[1:6]
src5 = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "measure-5.py"), encoding="utf-8").read()
sys.argv = ["", new, old, yunet, sface, out]
exec(compile(src5.split('\nVS = ["0"]')[0], "measure-5.py", "exec"))      # faces(), texture(), REC, S, font

runs = json.load(open(f"{new}/prompts.json", encoding="utf-8"))["runs"]
P = lambda i: next(p for p in (f"{new}/images/{i}.png", f"{old}/images/{i}.png") if os.path.exists(p))
I = lambda i: Image.open(P(i)).convert("RGB")
F = {}


def face(i):
    if i not in F:
        F[i] = faces(P(i), 2 if i.startswith("DL") else 1)
    return F[i]


port = {h: face(f"P-{h}-b1")[0]["_f"] for h in ("yura", "svetlana")}
cos = lambda f, h: float(REC.match(f["_f"], port[h], cv2.FaceRecognizerSF_FR_COSINE))
heroes = lambda i: ["yura", "svetlana"] if i.startswith("DL") else ["svetlana" if "svetlana" in i else "yura"]
tab = ["группа | кадр | пара | SFace: пара → новый | hf | grid | средняя разница пикселей, 0-255"]
for r in runs:
    a, b = r["pair"], r["id"]
    diff = float(np.abs(np.asarray(I(a), "float32") - np.asarray(I(b), "float32")).mean())
    for j, h in enumerate(heroes(b)):
        x, y = face(a)[j], face(b)[j]
        tab.append(f"{r['group']} | {b} {h} | {a} | {cos(x, h):.2f} → {cos(y, h):.2f} | {x['hf']} → {y['hf']} | {x['grid']} → {y['grid']} | {diff:.1f}")
open(f"{out}/faces-table.txt", "w").write("\n".join(tab) + "\n")
print("\n".join(tab))


def sheet(rows, name):
    W, H = max(sum(i.width + 8 for _, i in r) for r in rows), sum(max(i.height for _, i in r) + 30 for r in rows)
    c, y = Image.new("RGB", (W, H), "white"), 0
    d = ImageDraw.Draw(c)
    for r in rows:
        x = 0
        for t, i in r:
            d.text((x + 2, y + 6), t, fill="black", font=font)
            c.paste(i, (x, y + 28))
            x += i.width + 8
        y += max(i.height for _, i in r) + 30
    c.save(f"{out}/{name}", quality=92)


fit = lambda i, h: i.resize((round(i.width * h / i.height), h), Image.LANCZOS)


def crop(i, j, s=480, m=1.2):
    x, y, w, h = face(i)[j]["box"]
    q = max(w, h) * m / 2
    return I(i).crop([int(v) for v in (x + w / 2 - q, y + h / 2 - q, x + w / 2 + q, y + h / 2 + q)]).resize((s, s), Image.LANCZOS)


def native(i, j):
    x, y, w, h = face(i)[j]["box"]
    cx, cy = x + .5 * w, y + .6 * h
    return I(i).crop([int(v) for v in (cx - 48, cy - 48, cx + 48, cy + 48)]).resize((384, 384), Image.NEAREST)


for f in ("CU", "MS", "FL", "DL"):
    q = [r for r in runs if r["group"] == "Q" and r["id"].startswith(f)]
    sheet([[(i, fit(I(i), 900)) for r in q for i in (r["pair"], r["id"])]], f"cmp-{f}.jpg")
    for j, h in enumerate(heroes(f)):
        sheet([[(i, crop(i, j)) for r in q for i in (r["pair"], r["id"])]], f"face-{f}-{h}.jpg")
sheet([[(i, native(i, j)) for i in (r["pair"], r["id"])] + [(i, native(i, j)) for i in (r2["pair"], r2["id"])]
       for f in ("CU", "MS", "FL", "DL") for r, r2 in [[x for x in runs if x["group"] == "Q" and x["id"].startswith(f)]] for j in range(len(heroes(f)))], "native-skin.jpg")
for h in ("yura", "svetlana"):
    ids = [f"P-{h}-b1", f"H-{h}-2", f"HQ-{h}-2", f"HQc-{h}-2"]
    sheet([[(i, fit(I(i), 700)) for i in ids], [(i, crop(i, 0, 520)) for i in ids], [(i, native(i, 0)) for i in ids]], f"ref-{h}.jpg")
for g in ("R", "W", "X"):
    q = [r for r in runs if r["group"] == g]
    sheet([[(i, fit(I(i), 800)) for r in q[k:k + 2] for i in (r["pair"], r["id"])] for k in range(0, len(q), 2)], f"world-{g}.jpg" if g != "R" else "repeat.jpg")
