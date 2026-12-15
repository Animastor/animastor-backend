#!/usr/bin/env python3
"""results.zip of test 5 (unpacked, stage 1 or both) → sheets, faces.json, table. Needs opencv-python-headless and Pillow.
  python3 vps/measure-5.py <unpacked dir> <images dir of test 4> <yunet.onnx> <sface.onnx> <out dir>
Row 0 is the test 4 control (cfg 4, quality words in the prompt): the same reference and seed as v1 only for n=1 of CU, MS, FL.
Similarity: SFace cosine to the hero's portrait; weak on small faces and turned heads (see measure-4.py).
Texture is measured on native pixels of the face box centre: `hf` — std of the luma minus a 1.5 px blur; `grid` — how far the
spectrum lines of period 2, 4, 8, 16 px (VAE and patch lattice) stand above their neighbours, 1.0 = no lattice."""
import json, os, sys
from statistics import mean
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

src, prev, yunet, sface, out = sys.argv[1:6]
os.makedirs(out, exist_ok=True)
S = json.load(open(os.path.join(src, "state.json"), encoding="utf-8"))["runs"]
T = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
font = ImageFont.truetype(T, 15) if os.path.exists(T) else ImageFont.load_default(15)
REC = cv2.FaceRecognizerSF.create(sface, "")
HEROES, PLANS = ("yura", "svetlana"), ("CU", "MS", "FL", "DL")
NAMES = {"0": "тест 4: cfg 4 + слова качества", "1": "1 контроль: cfg 4", "2": "2: cfg 1.5, негатив пуст", "3": "3: cfg 2.5, негатив пуст",
         "2b": "2b: cfg 1.5, люди в негативе", "2c": "2c: cfg 2.0, люди в негативе",
         "4": "4: свои латенты рефа", "5": "5: свои латенты, 1024x1408"}


def P(rid):
    return os.path.join(prev, rid.replace("-v0-", "-v1-") + ".png") if "-v0-" in rid else os.path.join(src, "images", rid + ".png")


def faces(path, n):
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
    for x in sorted(got, key=lambda x: -x[-1]):
        cx, cy = x[0] + x[2] / 2, x[1] + x[3] / 2
        if not any(k[0] < cx < k[0] + k[2] and k[1] < cy < k[1] + k[3] for k in keep):
            keep.append(x)
    res = []
    for x in sorted(keep[:n], key=lambda x: x[0]):
        ed = abs(x[6] - x[4]) or 1
        res.append({"box": [round(float(v)) for v in x[:4]], "share": round(float(x[2] * x[3]) / w / h, 4),
                    "yaw": round(float((x[8] - (x[4] + x[6]) / 2) / ed), 2), **texture(im, x[:4]), "_f": REC.feature(REC.alignCrop(im, x))})
    return res


def texture(im, box):
    x, y, w, h = box
    g = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY).astype("float32")
    a = g[int(y + .2 * h):int(y + .85 * h), int(x + .15 * w):int(x + .85 * w)]
    hp = a - cv2.GaussianBlur(a, (0, 0), 1.5)
    n = min(a.shape) // 16 * 16
    if n < 32:
        return {"hf": round(float(hp.std()), 2), "grid": None}
    hp = hp[:n, :n] * np.outer(np.hanning(n), np.hanning(n))
    s, r = np.abs(np.fft.fft2(hp)) ** 2, []
    for prof in (s.sum(0), s.sum(1)):
        for k in (n // 16, n // 8, n // 4, 3 * n // 8, n // 2):
            near = [prof[(k + d) % n] for d in (-4, -3, 3, 4)] if n >= 64 else [prof[(k - 2) % n], prof[(k + 2) % n]]
            r.append(float(prof[k] / (np.median(near) + 1e-6)))
    return {"hf": round(float(hp.std()), 2), "grid": round(float(np.exp(np.mean(np.log(np.array(r) + 1e-6)))), 2)}


VS = ["0"] + sorted({r["variant"] for r in S.values() if r.get("variant") and r.get("ok")})
have = lambda f, v, n: f"{f}-v{v}-{n}" if (v != "0" or (n == 1 and f != "DL")) and os.path.exists(P(f"{f}-v{v}-{n}")) else None
F = {k: faces(P(k), 2 if k.startswith("DL") else 1) for k in [*S, *[f"W-{x}" for x in ("A-yura-1", "H-yura-2", "H-svetlana-2")],
     *filter(None, (have(f, v, n) for f in PLANS for v in VS for n in (1, 2)))]}
for ff in F.values():
    for f in ff:
        for h in HEROES:
            f["cos_" + h] = round(float(REC.match(f["_f"], F[f"P-{h}-b1"][0]["_f"], cv2.FaceRecognizerSF_FR_COSINE)), 3)
json.dump({k: [{a: b for a, b in f.items() if a != "_f"} for f in ff] for k, ff in F.items()},
          open(os.path.join(out, "faces.json"), "w"), indent=1, ensure_ascii=False)

print("прогон | доля лица, px, yaw, сходство Ю / С, hf, grid | время")
for k, ff in F.items():
    print(k, " ".join(f"{100 * f['share']:.1f}% {f['box'][2]}x{f['box'][3]} yaw{f['yaw']:+.2f} Ю{f['cos_yura']:.2f} С{f['cos_svetlana']:.2f} hf{f['hf']} g{f['grid']};" for f in ff), S.get(k, {}).get("exec_s", "—"), sep=" | ")
print("\nплан | вариант | сходство seed 1, seed 2, среднее | hf | grid")
for p in PLANS:
    for j, h in enumerate(HEROES if p == "DL" else ("yura",)):
        for v in VS:
            c = [F[i][j] for n in (1, 2) if (i := have(p, v, n)) and len(F[i]) > j]
            if c:
                g = [x["grid"] for x in c if x["grid"]]
                print(f"{p} {h}", v, " ".join(f"{x['cos_' + h]:.2f}" for x in c), f"{mean(x['cos_' + h] for x in c):.2f}",
                      f"{mean(x['hf'] for x in c):.2f}", f"{mean(g):.2f}" if g else "—", sep=" | ")


def sheet(rows, name, w, h):
    """rows: [(title, [(label, image)])], every cell is w x h."""
    cv = Image.new("RGB", (max(len(c) for _, c in rows) * (w + 6), len(rows) * (h + 46)), "white")
    d = ImageDraw.Draw(cv)
    for j, (t, c) in enumerate(rows):
        d.text((4, j * (h + 46) + 2), t, fill="black", font=font)
        for i, (lab, im) in enumerate(c):
            d.text((i * (w + 6) + 2, j * (h + 46) + 22), lab, fill=(60, 60, 60), font=font)
            cv.paste(im.resize((w, h), Image.BICUBIC), (i * (w + 6), j * (h + 46) + 42))
    cv.save(os.path.join(out, name), quality=90)


def face_crop(rid, j=0, m=1.15):
    x, y, w, g = F[rid][j]["box"]
    s = max(w, g) * m / 2
    return Image.open(P(rid)).convert("RGB").crop([int(v) for v in (x + w / 2 - s, y + g / 2 - s, x + w / 2 + s, y + g / 2 + s)])


def cells(f, n, j, fn):
    return [(f"{NAMES[v][:28]} {F[i][j]['cos_' + HEROES[j]]:.2f}", fn(i, j)) for v in VS if (i := have(f, v, n)) and len(F[i]) > j]


for f in PLANS:
    sheet([(f"{f}, seed {n}", [(NAMES[v], Image.open(P(i)).convert("RGB")) for v in VS if (i := have(f, v, n))]) for n in (1, 2)], f"grid-{f}.jpg", 480, 640)
refs = ("refs", [(k, face_crop(k)) for k in ("P-yura-b1", "A-yura-1", "H-yura-2", "P-svetlana-b1", "H-svetlana-2")])
for f in PLANS:
    sheet([refs] + [(f"{f} {h}, seed {n}", cells(f, n, j, face_crop)) for j, h in enumerate(HEROES if f == "DL" else HEROES[:1]) for n in (1, 2)], f"skin-{f}.jpg", 400, 400)


def native(rid, j):
    """96x96 native pixels of the cheek and mouth, nearest x4: the lattice is visible as it is."""
    x, y, w, g = F[rid][j]["box"]
    cx, cy = x + .5 * w, y + .6 * g
    return Image.open(P(rid)).convert("RGB").crop([int(v) for v in (cx - 48, cy - 48, cx + 48, cy + 48)]).resize((384, 384), Image.NEAREST)


sheet([(f"{f}, seed {n}", cells(f, n, 0, native)) for f in PLANS for n in (1, 2)], "native-skin.jpg", 384, 384)
