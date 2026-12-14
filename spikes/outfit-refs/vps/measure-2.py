#!/usr/bin/env python3
"""results.zip of spike 2 (unpacked) → sheets, faces.json, table. Needs opencv-python-headless and Pillow.
  python3 vps/measure-2.py <unpacked dir> <P0.png> <yunet.onnx> <sface.onnx> <out dir>
Similarity: SFace cosine to P0. On the images of spike 1: the same hero 0.60-0.76, other people 0.37-0.47, so the stock threshold 0.363
is useless here; weak on small faces and turned heads."""
import json, os, sys
from statistics import mean
import cv2
from PIL import Image, ImageDraw, ImageFont

src, p0, yunet, sface, out = sys.argv[1:6]
os.makedirs(out, exist_ok=True)
S = json.load(open(os.path.join(src, "state.json"), encoding="utf-8"))["runs"]
P = lambda rid: p0 if rid == "P0" else os.path.join(src, "images", rid + ".png")
T = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
font = lambda n: ImageFont.truetype(T, n) if os.path.exists(T) else ImageFont.load_default(n)
REC = cv2.FaceRecognizerSF.create(sface, "")


def face(path):
    """The best face: box, share of the frame, SFace feature."""
    im = cv2.imread(path)
    h, w = im.shape[:2]
    best = None
    for side in (320, 640, 1024):
        k = side / max(h, w)
        sm = cv2.resize(im, (round(w * k), round(h * k)), interpolation=cv2.INTER_AREA)
        _, f = cv2.FaceDetectorYN.create(yunet, "", (sm.shape[1], sm.shape[0]), 0.6, 0.3, 50).detect(sm)
        for x in f if f is not None else []:
            if (x[1] + x[3] / 2) / k < 0.65 * h and (best is None or x[-1] > best[-1]):
                best = x.copy()
                best[:14] /= k
    if best is None:
        return None
    return {"box": [round(float(v)) for v in best[:4]], "share": round(float(best[2] * best[3]) / w / h, 4), "score": round(float(best[-1]), 2),
            "_f": REC.feature(REC.alignCrop(im, best))}


F = {k: face(P(k)) for k in ["P0"] + [k for k, r in S.items() if r.get("ok")]}
for f in F.values():
    if f:
        f["cos_P0"] = round(float(REC.match(f["_f"], F["P0"]["_f"], cv2.FaceRecognizerSF_FR_COSINE)), 3)
for f in F.values():
    f and f.pop("_f")
json.dump(F, open(os.path.join(out, "faces.json"), "w"), indent=1)


def label(rid):
    f, r = F.get(rid), S.get(rid, {})
    return rid + (f"  лицо {100 * f['share']:.0f}% сх {f['cos_P0']:.2f}" if f else "  лица нет") + (f" {r['exec_s']:.0f}с" if r.get("exec_s") else "")


def sheet(rows, name, h, crop=False):
    W, body = 0, []
    for t, ids in rows:
        c = []
        for rid in ids:
            if not os.path.exists(P(rid)):
                c.append((rid + " нет", Image.new("RGB", (h * 3 // 4, h), (200, 200, 200))))
                continue
            im = Image.open(P(rid)).convert("RGB")
            f = F.get(rid)
            if crop and f:
                x, y, w, hh = f["box"]
                m = 0.4 * max(w, hh)
                im = im.crop([max(0, int(x - m)), max(0, int(y - m)), min(im.width, int(x + w + m)), min(im.height, int(y + hh + m))])
            c.append((f"{rid} сх {f['cos_P0']:.2f}" if crop and f else label(rid), im.resize((round(im.width * h / im.height), h))))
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


V = {"1": "1 — только A", "2": "2 — P0 (голые плечи) + A, роли разделены", "3": "3 — P1 (в одежде) + A, роли разделены",
     "4": "4 — P1 + A, одежда в тексте точно", "5": "5 — только P1", "0": "0 — только P0"}
ids = lambda frames, v: [f"{f}-v{v}-{n}" for f in frames for n in (1, 2, 3, 4)]
sheet([("P0 (портрет прода) и P1 (Edit из P0, для кадров)", ["P0", "P1-1", "P1-2"]), ("P1t — сразу моделью портретов 2512 (в кадрах не используется)", ["P1t-1", "P1t-2"]),
       ("A — полный рост", ["A-1", "A-2"])], "refs.jpg", 560)
sheet([(V[v], ids(("S1m", "S2m", "S3m"), v)) for v in "12345"], "grid-medium.jpg", 400)
sheet([(V[v], ids(("S1c",), v)) for v in "12345"], "grid-closeup.jpg", 560)
sheet([(V[v], ids(("S3f",), v)) for v in "123450"], "grid-full.jpg", 560)
sheet([("портреты", ["P0", "P1-1", "P1-2"])] + [(V[v], ids(("S1m", "S2m", "S3m"), v)) for v in "12345"], "faces-medium.jpg", 190, True)
sheet([("портрет, P1, лицо с A", ["P0", "P1-1", "A-1"])] + [(V[v], ids(("S1c",), v)) for v in "12345"], "faces-closeup.jpg", 420, True)

for k, r in S.items():
    if r.get("kind") != "frame" or not r.get("ok"):
        print(k, "ok" if r.get("ok") else "FAIL " + str(r.get("error"))[:90], r.get("exec_s"), r.get("vram_peak_mib"), F.get(k), r.get("problems"), r.get("refs"))
print("вариант | кадр | лиц найдено | доля лица | сходство с P0 ср. (мин) | время ср.")
for v in "123450":
    for f in ("S1m", "S2m", "S3m", "S1c", "S3f"):
        rr = [(S[i], F[i]) for i in ids((f,), v) if i in F]
        ff = [x for _, x in rr if x]
        if ff:
            c = [x["cos_P0"] for x in ff]
            print(v, f, f"{len(ff)}/{len(rr)}", f"{100 * mean(x['share'] for x in ff):.1f}%", f"{mean(c):.2f} ({min(c):.2f})", f"{mean(r['exec_s'] for r, _ in rr):.1f}", sep=" | ")
