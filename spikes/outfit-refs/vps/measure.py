#!/usr/bin/env python3
"""results.zip (unpacked) → sheets and faces.json. Needs opencv-python-headless and Pillow.
  python vps/measure.py <unpacked dir> <portrait-yura.png> <yunet.onnx> <out dir>
Faces are measured again at 320 / 640 / 1024 px: in wide frames a face is too small for 320."""
import json, os, sys
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

src, yura, model, out = sys.argv[1:5]
os.makedirs(out, exist_ok=True)
st = json.load(open(os.path.join(src, "state.json"), encoding="utf-8"))["runs"]
P = lambda rid: yura if rid == "portrait-yura" else os.path.join(src, "images", rid + ".png")
font = lambda n: ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", n) if os.path.exists("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf") else ImageFont.load_default(n)


def faces(path):
    im = cv2.imread(path)
    h, w = im.shape[:2]
    best = []
    for side in (320, 640, 1024):
        k = side / max(h, w)
        sm = cv2.resize(im, (round(w * k), round(h * k)), interpolation=cv2.INTER_AREA)
        _, f = cv2.FaceDetectorYN.create(model, "", (sm.shape[1], sm.shape[0]), 0.6, 0.3, 50).detect(sm)
        r = [{"box": [round(float(v) / k) for v in x[:4]], "share": round(float(x[2] * x[3]) / k / k / w / h, 4), "score": round(float(x[-1]), 2)} for x in (f if f is not None else [])]
        # One face = one box: drop a box whose centre is inside a better one, and "faces" low in a frame (a knee in D2-v1-1).
        keep = []
        for x in sorted(r, key=lambda x: -x["score"]):
            cx, cy = x["box"][0] + x["box"][2] / 2, x["box"][1] + x["box"][3] / 2
            inside = any(k2["box"][0] < cx < k2["box"][0] + k2["box"][2] and k2["box"][1] < cy < k2["box"][1] + k2["box"][3] for k2 in keep)
            if not inside and cy < 0.65 * h:
                keep.append(x)
        if len(keep) > len(best):
            best = keep
    return sorted(best, key=lambda x: x["box"][0])


F = {k: faces(P(k)) for k, r in st.items() if r.get("ok")}
F["portrait-yura"] = faces(yura)
json.dump(F, open(os.path.join(out, "faces.json"), "w"), indent=1)


def cell(rid, h):
    if not os.path.exists(P(rid)):
        im = Image.new("RGB", (h * 3 // 4, h), (200, 200, 200))
    else:
        im = Image.open(P(rid)).convert("RGB")
        im = im.resize((round(im.width * h / im.height), h))
    r, f = st.get(rid, {}), F.get(rid, [])
    lab = f"{rid}  лиц {len(f)}" + (f"  {r['exec_s']:.0f} с" if r.get("exec_s") else "")
    if rid[:2] in ("A-", "B-", "C-", "P-", "po"):
        lab = f"{rid}  лицо " + "/".join(f"{100 * x['share']:.1f}%" for x in f)
    return im, lab


def grid(rows, name, h=480):
    """rows: [(title, [run ids])]"""
    rr = [(t, [cell(x, h) for x in ids]) for t, ids in rows]
    W = max(sum(i.width + 6 for i, _ in c) for _, c in rr)
    cv = Image.new("RGB", (W, len(rr) * (h + 50)), "white")
    d, y = ImageDraw.Draw(cv), 0
    for t, cells in rr:
        d.text((4, y + 2), t, fill="black", font=font(18))
        x = 0
        for im, lab in cells:
            d.text((x + 2, y + 28), lab, fill=(60, 60, 60), font=font(14))
            cv.paste(im, (x, y + 48))
            x += im.width + 6
        y += h + 50
    cv.save(os.path.join(out, name), quality=88)


def crops(ids_by_row, name, idx, h=200):
    """Face crops; idx: 0 — left face, -1 — right face, None — the largest."""
    tiles = []
    for t, ids in ids_by_row:
        row = []
        for rid in ids:
            f = F.get(rid) or []
            if not f:
                continue
            b = (max(f, key=lambda x: x["share"]) if idx is None else f[idx])["box"]
            m = 0.45 * max(b[2], b[3])
            row.append((rid, Image.open(P(rid)).convert("RGB").crop((int(b[0] - m), int(b[1] - m), int(b[0] + b[2] + m), int(b[1] + b[3] + m)))))
        tiles.append((t, row))
    W = max([sum(round(i.width * h / i.height) + 4 for _, i in r) for _, r in tiles] + [300])
    cv = Image.new("RGB", (W, len(tiles) * (h + 40)), "white")
    d = ImageDraw.Draw(cv)
    for n, (t, r) in enumerate(tiles):
        x, y = 0, n * (h + 40)
        d.text((4, y), t, fill="black", font=font(15))
        for rid, im in r:
            d.text((x + 2, y + 20), rid, fill=(90, 90, 90), font=font(11))
            im = im.resize((round(im.width * h / im.height), h))
            cv.paste(im, (x, y + 38))
            x += im.width + 4
    cv.save(os.path.join(out, name), quality=90)


sv = [k for k in ("P-svetlana-1", "P-svetlana-2") if k in F]
for hero, p in (("yura", ["portrait-yura"]), ("svetlana", sv)):
    grid([("Портрет и вариант A (полный рост)", p + [f"A-{hero}-1", f"A-{hero}-2"]), ("Вариант B (по колено)", [f"B-{hero}-1", f"B-{hero}-2"]),
          ("Вариант C (лист)", [f"C-{hero}-1", f"C-{hero}-2"])], f"refs-{hero}.jpg", 520)
cols = lambda ks, v: [f"{k}-v{v}-{n}" for k in ks for n in (1, 2)]
T1 = {"0": "0 — только портрет", "1": "1 — портрет + реф одежды A", "2": "2 — только лист C"}
T2 = {"0": "0 — два портрета", "1": "1 — два рефа A", "2": "2 — два листа C"}
grid([(T1[v], cols(("S1", "S2", "S3"), v)) for v in "012"], "grid-1hero.jpg")
grid([(T2[v], cols(("D1", "D2", "D3"), v)) for v in "012"], "grid-2heroes.jpg")
crops([("портрет", ["portrait-yura"])] + [(T1[v], cols(("S1", "S2", "S3"), v)) for v in "012"], "faces-1hero.jpg", None)
for i, side in ((0, "left"), (-1, "right")):
    crops([("портреты", ["portrait-yura"] + sv)] + [(T2[v], cols(("D1", "D2", "D3"), v)) for v in "012"], f"faces-2heroes-{side}.jpg", i)
for k, r in st.items():
    print(k, "ok" if r.get("ok") else "FAIL " + str(r.get("error"))[:80], f"{r.get('exec_s')} с", f"{r.get('vram_peak_mib')} МиБ", "лица", [x["share"] for x in F.get(k, [])], "; ".join(r.get("problems", [])))
