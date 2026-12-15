#!/usr/bin/env python3
"""Does a Lanczos round trip (x0.5 or x0.75 and back) remove the skin lattice? Frames of test 5 stage 1, no GPU.
  python3 vps/rescale-5.py <unpacked results> <faces.json> <out dir>
All numbers are luma levels in the face box centre at full size, boxes from faces.json:
  grid   the ratio of measure-5.py      p2     amplitude of the period-2 lines (the VAE decoder checker), rms
  fine   rms of periods 2-5 px (the lattice and real micro detail)      edge   p95 of the gradient on the whole face box"""
import json, os, sys
from statistics import mean
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

src, fj, out = sys.argv[1:4]
F = json.load(open(fj))
F = F.get("faces", F)
T = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
font = ImageFont.truetype(T, 15)
KS = (None, 0.75, 0.5)
IDS = [f"{f}-v{v}-{n}" for f in ("CU", "MS", "FL") for v in "123" for n in (1, 2)]


def trip(im, k):
    return im if k is None else im.resize((round(im.width * k), round(im.height * k)), Image.LANCZOS).resize(im.size, Image.LANCZOS)


def measure(im, box):
    x, y, w, h = box
    g = np.asarray(im.convert("L"), dtype="float32")
    a = g[int(y + .2 * h):int(y + .85 * h), int(x + .15 * w):int(x + .85 * w)]
    n = min(a.shape) // 16 * 16
    if n < 32:
        return None
    win = np.outer(np.hanning(n), np.hanning(n))
    hp = (a - cv2.GaussianBlur(a, (0, 0), 1.5))[:n, :n] * win
    s, r = np.abs(np.fft.fft2(hp)) ** 2, []
    for prof in (s.sum(0), s.sum(1)):
        for k in (n // 16, n // 8, n // 4, 3 * n // 8, n // 2):
            near = [prof[(k + d) % n] for d in (-4, -3, 3, 4)] if n >= 64 else [prof[(k - 2) % n], prof[(k + 2) % n]]
            r.append(float(prof[k] / (np.median(near) + 1e-6)))
    c = a[:n, :n]
    s = np.abs(np.fft.fft2((c - c.mean()) * win)) ** 2 / (win ** 2).sum() / n ** 2
    f = np.abs(np.fft.fftfreq(n))
    rad = np.hypot(*np.meshgrid(f, f))
    ny = (f >= .5 - 1.5 / n)
    lines = s[ny].sum() + s[:, ny].sum() - s[np.ix_(ny, ny)].sum()
    e = g[int(y):int(y + h), int(x):int(x + w)]
    grad = np.hypot(cv2.Sobel(e, cv2.CV_32F, 1, 0) / 8, cv2.Sobel(e, cv2.CV_32F, 0, 1) / 8)
    return {"grid": float(np.exp(np.mean(np.log(np.array(r) + 1e-6)))), "p2": float(np.sqrt(lines)),
            "fine": float(np.sqrt(s[rad >= .2].sum())), "edge": float(np.percentile(grad, 95))}


def native(im, box):
    x, y, w, h = box
    cx, cy = x + .5 * w, y + .6 * h
    return im.crop([int(v) for v in (cx - 48, cy - 48, cx + 48, cy + 48)]).resize((384, 384), Image.NEAREST)


os.makedirs(out, exist_ok=True)
R, C = {}, {}
for i in IDS:
    im, box = Image.open(os.path.join(src, "images", i + ".png")).convert("RGB"), F[i][0]["box"]
    v = [trip(im, k) for k in KS]
    R[i], C[i] = [measure(x, box) for x in v], [native(x, box) for x in v]
K = ("grid", "p2", "fine", "edge")
print("кадр | " + " | ".join(f"{k}: до, x0.75, x0.5" for k in K))
row = lambda t, rs: print(t, *[" ".join(f"{mean(r[j][k] for r in rs):.2f}" for j in range(3)) for k in K], sep=" | ")
for i in IDS:
    row(i, [R[i]])
print()
for f in ("CU", "MS", "FL"):
    for v in "123":
        row(f"{f} вариант {v}, среднее", [R[f"{f}-v{v}-{n}"] for n in (1, 2)])
    row(f"{f} все", [R[i] for i in IDS if i.startswith(f)])
for f in ("CU", "MS", "FL"):
    ids = [i for i in IDS if i.startswith(f)]
    cv = Image.new("RGB", (6 * 390, 3 * 408), "white")
    d = ImageDraw.Draw(cv)
    for x, i in enumerate(ids):
        for y, t in enumerate(("до", "x0.75", "x0.5")):
            d.text((x * 390 + 2, y * 408 + 2), f"{i}  {t}", fill="black", font=font)
            cv.paste(C[i][y], (x * 390, y * 408 + 22))
    cv.save(os.path.join(out, f"rescale-native-{f}.jpg"), quality=92)
