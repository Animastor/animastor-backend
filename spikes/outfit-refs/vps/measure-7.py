#!/usr/bin/env python3
"""Test 7: frames with the new references A next to the control (old references, same card) → sheets, faces-table.txt.
  python3 -I vps/measure-7.py <unpacked test 7> <images dir of test 4> <yunet.onnx> <sface.onnx> <out dir>
Face and texture code is measure-5.py itself (its part before the sheets)."""
import json, os, sys
new, t4, yunet, sface, out = sys.argv[1:6]
src5 = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "measure-5.py"), encoding="utf-8").read()
sys.argv = ["", new, t4, yunet, sface, out]
exec(compile(src5.split('\nVS = ["0"]')[0], "measure-5.py", "exec"))
runs = json.load(open(f"{new}/prompts.json", encoding="utf-8"))["runs"]
P = lambda i: next(p for p in (f"{new}/images/{i}.png", f"{t4}/{i}.png") if os.path.exists(p))
I = lambda i: Image.open(P(i)).convert("RGB")
F = {}


def face(i):
    if i not in F:
        F[i] = faces(P(i), 2 if i.startswith("DL") else 1)
    return F[i]


port = {h: face(f"P-{h}-b1")[0]["_f"] for h in ("yura", "svetlana")}
cos = lambda i, j, h: float(REC.match(face(i)[j]["_f"], port[h], cv2.FaceRecognizerSF_FR_COSINE))
tab = ["кадр | герой | SFace | yaw | лицо, px | hf | grid | время, с"]
for i, n in [(x, "") for x in ("A-yura-1", "H-yura-1", "H-yura-2", "H-svetlana-1", "H-svetlana-2")] + [(r["id"], r) for r in runs]:
    for j, h in enumerate(["yura", "svetlana"] if i.startswith("DL") else ["svetlana" if "svetlana" in i else "yura"]):
        f = face(i)[j]
        tab.append(f"{i} | {h} | {cos(i, j, h):.2f} | {f['yaw']:+.2f} | {f['box'][2]} | {f['hf']} | {f['grid']} | {S.get(i, {}).get('exec_s', '—')}")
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


for h, ids in (("yura", ["P-yura-b1", "A-yura-1", "H-yura-2", "K-yura-1", "K-yura-2"]), ("svetlana", ["P-svetlana-b1", "H-svetlana-1", "H-svetlana-2", "K-svetlana-1", "K-svetlana-2"])):
    sheet([[(i, fit(I(i), 620)) for i in ids], [(f"{i} {cos(i, 0, h):.2f}", crop(i, 0)) for i in ids]], f"ref-{h}.jpg")
for f in ("CU", "MS", "FL", "DL"):
    vs = ["c", "k11", "k22", "k21", "k12"] if f == "DL" else ["c", "k1", "k2"]
    g = [[f"{f}-{v}-{n}" for v in vs] for n in (1, 2)]
    sheet([[(i, fit(I(i), 800)) for i in r] for r in g], f"cmp-{f}.jpg")
    for j, h in enumerate(["yura", "svetlana"] if f == "DL" else ["yura"]):
        sheet([[(f"{i} {cos(i, j, h):.2f}", crop(i, j)) for i in r] for r in g], f"face-{f}-{h}.jpg")
