#!/usr/bin/env python3
"""Test 5 "cfg and how the references are fed" → zip for the node.
  python3 vps/make-bundle-5.py <report dir of test 4> out.zip
v1 cfg 4, current negative       v2 cfg 1.5, negative " "       v3 cfg 2.5, negative " "      (stage 1, stock encoder)
v2b cfg 1.5, negative "other people, crowd"      v2c cfg 2.0, the same negative               (stage 1, added 15.12 after v1-v3)
v4 the better cfg of v2b/v2c, the same negative, own VAEEncode -> ReferenceLatent, 768x1024    (stage 2)
v5 as v4 with a 1024x1408 frame, FL and DL only                                                (stage 2)
Frame texts are those of the test 4 control minus the quality suffix. The yura reference goes with the seed, so variants
are compared pair by pair: n=1 A-yura-1, n=2 H-yura-2. The zip holds book data, it is NOT committed: the repo is public."""
import hashlib, json, os, sys, zipfile

prev, out = sys.argv[1:3]
NODE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "node")
load = lambda n: json.load(open(os.path.join(prev, n), encoding="utf-8"))
old, state = {r["id"]: r for r in load("prompts.json")["runs"]}, load("state.json")["runs"]
REF = {1: {"yura": "A-yura-1", "svetlana": "H-svetlana-2"}, 2: {"yura": "H-yura-2", "svetlana": "H-svetlana-2"}}
NEG = "other people, crowd"      # the units' own negative without the profile negativeBase "blurry, low quality, artifacts"
SUFFIX = ", image quality: highly detailed, sharp focus"
given, png = [], {}
for i in ("P-yura-b1", "P-svetlana-b1", "A-yura-1", "H-yura-2", "H-svetlana-2"):
    png[i] = open(os.path.join(prev, "images", i + ".png"), "rb").read()
    r = state[i]
    assert r["ok"] and not r["problems"]
    given.append({**{k: r[k] for k in ("id", "kind", "seed", "size", "prompt", "check", "problems", "ok")}, "sha256": hashlib.sha256(png[i]).hexdigest()})

runs = []
for stage in (1, 2):
    for n in (1, 2):      # seed by seed: a stopped run still gives equal variants
        for f in ("CU", "MS", "FL", "DL"):
            o = old[f"{f}-v1-{n}"]
            assert o["prompt"].count(SUFFIX) == 1
            text = o["prompt"].replace(SUFFIX, "")
            assert not any(w in text.lower() for w in ("detailed", "sharp", "4k", "8k", "hdr", "texture", "quality"))
            hs = [x.split("-")[-1] for x in o["refs"]]
            base = dict(o, prompt=text, stage=stage, n=n, refs=[("" if f == "FL" else "W-") + REF[n][h] for h in hs])
            assert base["negative"].startswith(NEG + ", ") and base["size"] == [768, 1024]
            if stage == 1:
                vs = {"1": {"cfg": 4.0}, "2": {"cfg": 1.5, "negative": " "}, "3": {"cfg": 2.5, "negative": " "},
                      "2b": {"cfg": 1.5, "negative": NEG}, "2c": {"cfg": 2.0, "negative": NEG}}
            else:
                vs = {"4": {"negative": NEG, "ref_mode": "latent"}}
                if f in ("FL", "DL"):
                    vs["5"] = {"negative": NEG, "ref_mode": "latent", "size": [1024, 1408]}
            runs += [dict(base, id=f"{f}-v{v}-{n}", variant=v, **d) for v, d in vs.items()]
assert len({r["id"] for r in runs}) == len(runs) == 52
D = "image-refs-cfg-test/"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for fn in sorted(os.listdir(NODE)):
        if fn.endswith((".py", ".sh", ".json")):
            z.write(os.path.join(NODE, fn), D + fn)
    z.writestr(D + "prompts.json", json.dumps({"name": D[:-1], "stage2_cfg": [1.5, 2.0], "given": given, "runs": runs}, ensure_ascii=False, indent=1))
    for i in png:
        z.writestr(f"{D}given/{i}.png", png[i])
print(len(runs), "прогонов →", out)
