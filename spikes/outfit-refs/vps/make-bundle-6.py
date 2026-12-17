#!/usr/bin/env python3
"""Test 6 "quantisation of Edit-2511" + the control without the world description → zip for the node.
  python3 vps/make-bundle-6.py <results.zip of test 5, stage 2b> <prompts.json of test 4> out.zip
Everything is paired with a frame of test 5 and differs from it in ONE thing.
 R  MS-v2c-1 again, Q4: must repeat test 5 byte for byte, otherwise the node changed and the pairs are not valid
 W  2c on Q4 without `modern_world` (epoch instead, as the prod builder gives for the cleaned book): MS, FL x 2 seeds
 X  the same cleaned text on the three frames of test 5 that DID show science fiction behind the window (2c showed none)
 Q  2c on fp8mixed: CU, MS, FL, DL x 2 seeds
 A  reference A on fp8mixed, everything else as H-yura-2 / H-svetlana-2 (cfg 4); Ac — the same with cfg 2 and the 2c negative
The zip holds book data, it is NOT committed: the repo is public."""
import json, os, sys, zipfile

res, prev, out = sys.argv[1:4]
NODE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "node")
Z = zipfile.ZipFile(res)
T5 = json.loads(Z.read("prompts.json"))
old = {r["id"]: r for r in T5["runs"]}
state = json.loads(Z.read("state.json"))["runs"]
refs = {r["id"]: r for r in json.load(open(prev, encoding="utf-8"))["runs"]}
REV = "f68ace85e60b4a02a323e394253731947657b7d2"
FP8 = {"name": "qwen_image_edit_2511_fp8mixed.safetensors", "size": 20533762817,
       "sha256": "c9fdc158e46d3b61ef75f21ae866ca2fe808bf4a53643120d1c1e87c19280a4e",
       "url": f"https://huggingface.co/Comfy-Org/Qwen-Image-Edit/resolve/{REV}/split_files/diffusion_models/qwen_image_edit_2511_fp8mixed.safetensors"}
WORLD = ("Global setting of the early twenty-first century, characterized by rapid scientific progress, artificial intelligence, biotechnology, "
         "robotics, space projects, military conflicts, social division, and algorithmic influence on information and belief., daytime, variable, "
         "tense and divided, natural daylight, rapid technological change with persistent social conflict, ")
NEG = "other people, crowd"


def run(src, rid, group, clean=False, **kw):
    r = {k: v for k, v in old[src].items() if k != "stage"}
    # cfg of the stage 2 frames was an argument of the runner, the state holds the real one
    r.update(id=rid, group=group, pair=src, cfg=state[src]["cfg"], **kw)
    if clean:
        assert r["prompt"].count(WORLD) == 1
        r["prompt"] = r["prompt"].replace(WORLD, "early 21st century, ")
        assert not any(w in r["prompt"] for w in ("robotics", "space", "conflict", "tense"))
    return r


runs = [run("MS-v2c-1", "MS-r2c-1", "R")]
runs += [run(f"{f}-v2c-{n}", f"{f}-w2c-{n}", "W", clean=True) for n in (1, 2) for f in ("MS", "FL")]
runs += [run(s, s.replace("-v", "-x"), "X", clean=True) for s in ("MS-v2b-1", "FL-v3-1", "FL-v5-2")]
runs += [run(f"{f}-v2c-{n}", f"{f}-q2c-{n}", "Q", unet=FP8["name"]) for n in (1, 2) for f in ("CU", "MS", "FL", "DL")]
for h in ("yura", "svetlana"):
    a = refs[f"H-{h}-2"]
    runs += [dict(a, id=f"HQ-{h}-2", group="A", pair=f"H-{h}-2", cfg=4.0, refs=[f"P-{h}-b1"], unet=FP8["name"]),
             dict(a, id=f"HQc-{h}-2", group="Ac", pair=f"H-{h}-2", cfg=2.0, negative=NEG, refs=[f"P-{h}-b1"], unet=FP8["name"])]
assert len({r["id"] for r in runs}) == len(runs) == 20
assert all(r["cfg"] == 2.0 and r["negative"] == NEG and r["size"] == [768, 1024] for r in runs if r["group"] in "RWQ")
D = "image-refs-quant-test/"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for fn in sorted(os.listdir(NODE)):
        if fn.endswith((".py", ".sh", ".json")):
            z.write(os.path.join(NODE, fn), D + fn)
    z.writestr(D + "prompts.json", json.dumps({"name": D[:-1], "free_gb": 25, "models": [FP8], "given": T5["given"], "runs": runs}, ensure_ascii=False, indent=1))
    for g in T5["given"]:
        z.writestr(f"{D}given/{g['id']}.png", Z.read(f"images/{g['id']}.png"))
for r in runs:
    print(r["group"], r["id"], "<-", r["pair"], "cfg", r["cfg"], r["size"], r["seed"], r["refs"], r.get("ref_mode", ""), r.get("unet", "Q4")[-8:])
