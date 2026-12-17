#!/usr/bin/env python3
"""Test 7 "reference A with cfg 2.0 on Q4" → zip for the node.
  python3 vps/make-bundle-7.py <results.zip of test 5, stage 2b> <prompts.json of test 4> out.zip
 K  reference A as H-<hero>-<n> of test 4 (1024x1360, seeds 1001 and 2002, the same text) with cfg 2 and the 2c negative: 4 runs
 C  2c once more with the OLD references: the node has an L40S now, test 5 ran on an A100, so this is the control: 8 runs
 N  the 2c frames of test 5 with the new references, everything else untouched, the world description included.
The candidate is chosen by eye afterwards, so the frames are made for both (id suffix = candidate; DL: yura, svetlana): one command
on the node instead of two visits. CU, MS, FL x 2 candidates x 2 seeds + DL x 4 combinations x 2 seeds = 20 runs.
The zip holds book data, it is NOT committed: the repo is public."""
import json, os, sys, zipfile

res, prev, out = sys.argv[1:4]
NODE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "node")
Z = zipfile.ZipFile(res)
T5 = json.loads(Z.read("prompts.json"))
old = {r["id"]: r for r in T5["runs"]}
hi = {r["id"]: r for r in json.load(open(prev, encoding="utf-8"))["runs"]}
NEG = "other people, crowd"
runs = [dict(hi[f"H-{h}-{n}"], id=f"K-{h}-{n}", group="K", pair=f"H-{h}-{n}", cfg=2.0, negative=NEG, refs=[f"P-{h}-b1"])
        for n in (2, 1) for h in ("yura", "svetlana")]
for n in (1, 2):
    for f in ("CU", "MS", "FL", "DL"):
        o = {k: v for k, v in old[f"{f}-v2c-{n}"].items() if k != "stage"}
        assert o["cfg"] == 2.0 and o["negative"] == NEG and o["size"] == [768, 1024] and "robotics" in o["prompt"]
        runs.append(dict(o, id=f"{f}-c-{n}", group="C", pair=o["id"]))      # next to the frames it is compared with
        w = "" if f == "FL" else "W-"
        for c in ("22", "11", "21", "12") if f == "DL" else ("2", "1"):
            runs.append(dict(o, id=f"{f}-k{c}-{n}", group="N", pair=f"{f}-c-{n}", refs=[f"{w}K-{h}-{i}" for h, i in zip(("yura", "svetlana"), c)]))
assert len({r["id"] for r in runs}) == len(runs) == 32
given = T5["given"]
D = "image-refs-refA-test/"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for fn in sorted(os.listdir(NODE)):
        if fn.endswith((".py", ".sh", ".json")):
            z.write(os.path.join(NODE, fn), D + fn)
    z.writestr(D + "prompts.json", json.dumps({"name": D[:-1], "given": given, "runs": runs}, ensure_ascii=False, indent=1))
    for g in given:
        z.writestr(f"{D}given/{g['id']}.png", Z.read(f"images/{g['id']}.png"))
for r in runs:
    print(r["group"], r["id"], "<-", r["pair"], "cfg", r["cfg"], r["size"], r["seed"], r["refs"])
