#!/usr/bin/env python3
"""Test 4 "the face with reference A" → zip for the node.
  python3 vps/make-bundle-4.py <report dir of test 3> out.zip
Frame texts, portraits and reference A are taken from test 3 byte for byte: variants differ only in the references.
  v1  as test 3: W-A (CU, MS, DL), A (FL)     v2  the same with A-hi     v3  portrait + A-hi (CU, FL)
The zip holds book data, so it is NOT committed: the repo is public."""
import hashlib, json, os, sys, zipfile

prev, out = sys.argv[1:3]
NODE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "node")
load = lambda n: json.load(open(os.path.join(prev, n), encoding="utf-8"))
old, state = {r["id"]: r for r in load("prompts.json")["runs"]}, load("state.json")["runs"]
HEROES = ("yura", "svetlana")
TALL, HI = [768, 1024], [1024, 1360]      # 1365 is not a multiple of 16, the model would give 1360 anyway
GIVEN = [f"{k}-{h}-{n}" for h in HEROES for k, n in (("P", "b1"), ("A", "1"))]
given, png = [], {}
for i in GIVEN:
    png[i] = open(os.path.join(prev, "images", i + ".png"), "rb").read()
    r = state[i]
    assert r["ok"] and not r["problems"]
    given.append({**{k: r[k] for k in ("id", "kind", "seed", "size", "prompt", "check", "problems", "ok")}, "sha256": hashlib.sha256(png[i]).hexdigest()})

runs = []
for h in HEROES:
    for n in (1, 2):
        a = old[f"A-{h}-{n}"]
        text = a["prompt"].replace("neutral expression, closed mouth.", "neutral expression, closed mouth, no smile.")
        assert text != a["prompt"] and a["refs"] == [f"P-{h}"]
        runs.append(dict(a, id=f"H-{h}-{n}", size=HI, prompt=text))
BASE = {"CU": "v3", "MS": "v3", "FL": "v2", "DL": "v3"}      # the test 3 variant accepted into the ADR
SPLIT = ("Picture 1 — face and hair of yura: use only the identity, do not take clothing from this picture, ignore its background, pose and lighting. "
         "Picture 2 — the same person yura: take all clothing and shoes exactly from this picture, ignore its background, pose and lighting.")
ROLE = "Picture 1 — yura: identity and clothing of this person, ignore background, pose and lighting."
for n in (1, 2):      # seed by seed: a stopped run still gives equal variants
    for f, v0 in BASE.items():
        o = old[f"{f}-{v0}-{n}"]
        hs = [x[2:] for x in o["refs"]]
        for v, kind in (("1", "A"), ("2", "H"), ("3", None)):
            if v == "3" and f not in ("CU", "FL"):
                continue
            r = dict(o, id=f"{f}-v{v}-{n}", variant=v, size=TALL)
            if v == "3":
                assert o["prompt"].count(ROLE) == 1
                r.update(refs=["P-yura", "H-yura"], prompt=o["prompt"].replace(ROLE, SPLIT))
            else:
                r["refs"] = [("" if f == "FL" else "W-") + f"{kind}-{h}" for h in hs]
            runs.append(r)
assert len({r["id"] for r in runs}) == len(runs) and max(len(r["refs"]) for r in runs) == 2
D = "image-refs-face-test/"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for fn in sorted(os.listdir(NODE)):
        if fn.endswith((".py", ".sh", ".json")):
            z.write(os.path.join(NODE, fn), D + fn)
    z.writestr(D + "prompts.json", json.dumps({"name": D[:-1], "given": given, "runs": runs}, ensure_ascii=False, indent=1))
    for i in GIVEN:
        z.writestr(f"{D}given/{i}.png", png[i])
print(len(runs), "прогонов →", out)
