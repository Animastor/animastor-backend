#!/usr/bin/env python3
"""results.zip of test 4 (unpacked) → sheets, faces.json, table. Needs opencv-python-headless and Pillow.
  python3 vps/measure-4.py <unpacked dir> <yunet.onnx> <sface.onnx> <out dir>
Similarity: SFace cosine to the hero's picked portrait (the one A was made from). Calibration of spike 1: the same hero 0.60-0.76,
other people 0.37-0.47; weak on small faces and turned heads. Frontal: |nose offset from the eye midpoint| < 0.15 eye distance."""
import json, os, sys
from statistics import mean
import cv2
from PIL import Image, ImageDraw, ImageFont

src, yunet, sface, out = sys.argv[1:5]
os.makedirs(out, exist_ok=True)
S = json.load(open(os.path.join(src, "state.json"), encoding="utf-8"))["runs"]
P = lambda rid: os.path.join(src, "images", rid + ".png")
T = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
font = lambda n: ImageFont.truetype(T, n) if os.path.exists(T) else ImageFont.load_default(n)
REC = cv2.FaceRecognizerSF.create(sface, "")
HEROES = ("yura", "svetlana")
PORT = {h: f"P-{h}-b1" for h in HEROES}


def faces(path, n):
    """Up to n best faces (centre in the upper 65 %), left to right: box, share, yaw, SFace feature."""
    im = cv2.imread(path)
    h, w = im.shape[:2]
    got = []
    for side in (320, 640, 1024):
        k = side / max(h, w)
        sm = cv2.resize(im, (round(w * k), round(h * k)), interpolation=cv2.INTER_AREA)
        _, f = cv2.FaceDetectorYN.create(yunet, "", (sm.shape[1], sm.shape[0]), 0.6, 0.3, 50).detect(sm)
        for x in f if f is not None else []:
            x = x.copy()
            x[:14] /= k
            if (x[1] + x[3] / 2) < 0.65 * h:
                got.append(x)
    keep = []
    for x in sorted(got, key=lambda x: -x[-1]):          # one detection per face: drop boxes whose centre is inside a kept one
        cx, cy = x[0] + x[2] / 2, x[1] + x[3] / 2
        if not any(k[0] < cx < k[0] + k[2] and k[1] < cy < k[1] + k[3] for k in keep):
            keep.append(x)
    res = []
    for x in sorted(keep[:n], key=lambda x: x[0]):
        ed = abs(x[6] - x[4]) or 1
        res.append({"box": [round(float(v)) for v in x[:4]], "share": round(float(x[2] * x[3]) / w / h, 4), "score": round(float(x[-1]), 2),
                    "yaw": round(float((x[8] - (x[4] + x[6]) / 2) / ed), 2), "_f": REC.feature(REC.alignCrop(im, x))})
    return res


cos = lambda a, b: round(float(REC.match(a["_f"], b["_f"], cv2.FaceRecognizerSF_FR_COSINE)), 3)
F = {k: faces(P(k), 2 if r.get("frame") == "DL" else 1) for k, r in S.items() if r.get("ok")}
for h in HEROES:
    for k in "AH":
        F[f"W-{k}-{h}-1"] = faces(P(f"W-{k}-{h}-1"), 1)
for k, ff in F.items():
    for f in ff:
        for h in HEROES:
            f["cos_" + h] = cos(f, F[PORT[h]][0])
dump = {k: [{a: b for a, b in f.items() if a != "_f"} for f in ff] for k, ff in F.items()}
json.dump({"portraits": PORT, "faces": dump}, open(os.path.join(out, "faces.json"), "w"), indent=1, ensure_ascii=False)


def hero_of(rid):
    return "svetlana" if "svetlana" in rid else "yura"


def label(rid):
    ff, r = F.get(rid, []), S.get(rid, {})
    if not ff:
        return rid + "  лица нет"
    if len(ff) == 2:
        return rid + "  " + " / ".join(f"Ю{f['cos_yura']:.2f} С{f['cos_svetlana']:.2f}" for f in ff)
    f = ff[0]
    return rid + f"  лицо {100 * f['share']:.0f}% сх {f['cos_' + hero_of(rid)]:.2f}" + (f" {r['exec_s']:.0f}с" if r.get("exec_s") else "")


def short(rid):
    ff = F.get(rid, [])
    return rid if not ff else rid + " " + " ".join(f"{f['cos_' + (hero_of(rid) if len(ff) == 1 else HEROES[j])]:.2f}" for j, f in enumerate(ff))


def sheet(rows, name, h, crop=False):
    W, body = 0, []
    for t, ids in rows:
        c = []
        for rid in ids:
            if not os.path.exists(P(rid)):
                c.append((rid + " нет", Image.new("RGB", (h * 3 // 4, h), (200, 200, 200))))
                continue
            im = Image.open(P(rid)).convert("RGB")
            ff = F.get(rid, [])
            if crop and ff:
                x0 = min(f["box"][0] for f in ff); y0 = min(f["box"][1] for f in ff)
                x1 = max(f["box"][0] + f["box"][2] for f in ff); y1 = max(f["box"][1] + f["box"][3] for f in ff)
                m = 0.4 * max(x1 - x0, y1 - y0) / len(ff)
                im = im.crop([max(0, int(x0 - m)), max(0, int(y0 - m)), min(im.width, int(x1 + m)), min(im.height, int(y1 + m))])
            c.append((short(rid) if crop else label(rid), im.resize((round(im.width * h / im.height), h))))
        body.append((t, c))
        W = max(W, sum(i.width + 6 for _, i in c))
    cv = Image.new("RGB", (W, len(body) * (h + 46)), "white")
    d = ImageDraw.Draw(cv)
    for n, (t, c) in enumerate(body):
        x, y = 0, n * (h + 46)
        d.text((4, y), t, fill="black", font=font(17))
        for lab, im in c:
            d.text((x + 2, y + 25), lab, fill=(60, 60, 60), font=font(12))
            cv.paste(im, (x, y + 42))
            x += im.width + 6
    cv.save(os.path.join(out, name), quality=88)


V = {"1": "1 — контроль: A-waist, FL — A", "2": "2 — A-hi-waist, FL — A-hi", "3": "3 — портрет + A-hi (только CU и FL)"}
PLANS = ("CU", "MS", "FL", "DL")
ids = lambda frames, v: [f"{f}-v{v}-{n}" for f in frames if v != "3" or f in ("CU", "FL") for n in (1, 2)]
REFS = lambda h: [f"P-{h}-b1", f"A-{h}-1", f"H-{h}-1", f"H-{h}-2", f"W-A-{h}-1", f"W-H-{h}-1"]
sheet([(h, REFS(h)) for h in HEROES], "refs.jpg", 520)
sheet([(h, REFS(h)) for h in HEROES], "refs-faces.jpg", 420, True)
sheet([(V[v], ids(PLANS, v)) for v in "123"], "grid.jpg", 440)
for f, vs in (("CU", "123"), ("FL", "123"), ("MS", "12"), ("DL", "12")):
    sheet([(V[v], [PORT["yura"]] + ([PORT["svetlana"]] if f == "DL" else []) + ids((f,), v)) for v in vs], f"faces-{f}.jpg", 420, True)

print("прогон | доля лица | лицо, px | yaw | сходство Ю / С | время")
for k, r in S.items():
    if r["kind"] != "portrait":
        print(k, " ".join(f"{100 * f['share']:.1f}% {f['box'][2]}x{f['box'][3]} yaw{f['yaw']:+.2f} Ю{f['cos_yura']:.2f} С{f['cos_svetlana']:.2f};" for f in F[k]), r.get("exec_s", "готовый"), sep=" | ")
print("план | вариант | сходство к портрету: seed 1, seed 2, среднее")
for p in PLANS:
    for j, h in enumerate(HEROES if p == "DL" else ("yura",)):
        for v in "123":
            cs = [F[i][j]["cos_" + h] for i in ids((p,), v)]
            if cs:
                print(p + (" " + h if p == "DL" else ""), v, *[f"{c:.2f}" for c in cs], f"{mean(cs):.2f}", sep=" | ")


def skin(rows, name, h=420):
    """Faces at the same size on the sheet, hero yura: spots and skin texture are judged by eye."""
    cv, f = Image.new("RGB", (4 * (h + 6), len(rows) * (h + 44)), "white"), font(15)
    d = ImageDraw.Draw(cv)
    for j, (t, rids) in enumerate(rows):
        d.text((4, j * (h + 44) + 2), t, fill="black", font=f)
        for i, k in enumerate(rids):
            x, y, w, g = F[k][0]["box"]
            s = max(w, g) * 1.15
            im = Image.open(P(k)).convert("RGB").crop([int(v) for v in (x + w / 2 - s / 2, y + g / 2 - s / 2, x + w / 2 + s / 2, y + g / 2 + s / 2)])
            d.text((i * (h + 6) + 2, j * (h + 44) + 22), f"{k}  лицо {w}x{g} px", fill=(60, 60, 60), font=f)
            cv.paste(im.resize((h, h), Image.BICUBIC), (i * (h + 6), j * (h + 44) + 42))
    cv.save(os.path.join(out, name), quality=90)


by = lambda fs, vs, n: [f"{f}-v{v}-{n}" for f in fs for v in vs]
skin([("рефы Юры", ["A-yura-1", "H-yura-1", "H-yura-2"]),
      ("CU: 1 контроль, 2 A-hi, 3 портрет + A-hi", by(["CU"], "123", 1)), ("", by(["CU"], "123", 2)),
      ("MS и DL (Юра): 1 контроль, 2 A-hi", by(["MS", "DL"], "12", 1)), ("", by(["MS", "DL"], "12", 2)),
      ("FL: 1 контроль, 2 A-hi, 3 портрет + A-hi", by(["FL"], "123", 1)), ("", by(["FL"], "123", 2))], "skin.jpg")
