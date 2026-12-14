#!/usr/bin/env python3
"""Spike 2 (one hero): prompts of two book copies + the portrait P0 → zip for the node.
  python3 vps/make-bundle-2.py vague.json exact.json <P0.png> <sha256 of P0> out.zip
vague.json — passport as in prod; exact.json — the test copy with exact clothes.
The zip holds book data, so it is NOT committed: the repo is public."""
import hashlib, json, os, sys, zipfile

vague_p, exact_p, p0, sha, out = sys.argv[1:6]
vague, exact = (json.load(open(p, encoding="utf-8")) for p in (vague_p, exact_p))
NODE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "node")
portrait = open(p0, "rb").read()
assert hashlib.sha256(portrait).hexdigest() == sha, "портрет не равен закреплённому"
TALL, H = [768, 1024], "yura"
NEG_REF = "cropped, feet out of frame, bare feet, several people, text, caption, watermark, frame, border, blurry, low quality, artifacts"
NEG_P = "blurry, low quality, artifacts"
TOP = "wearing a plain dark crew-neck top, shoulders covered"
wear = exact["heroes"][H]["clothes"].strip().rstrip(".")
pp = vague["heroes"][H]["portrait_prompt"]
assert pp.count("head and shoulders, ") == 1 and wear not in json.dumps(vague)

runs = []
for n, s in ((1, 1001), (2, 2002)):      # only to see what the portrait model itself gives; not used in the frames
    runs.append(dict(id=f"P1t-{n}", kind="portrait", seed=s, size=TALL, refs=[], prompt=pp.replace("head and shoulders, ", f"head and shoulders, {TOP}, "), negative=NEG_P))
for n, s in ((1, 1001), (2, 2002)):      # P1 for the frames: the SAME face as P0, only the clothing differs
    runs.append(dict(id=f"P1-{n}", kind="portrait", seed=s, size=TALL, refs=["P0"], negative=NEG_P,
                     prompt=f"Picture 1 — {H}: keep the same face, hair, expression, pose, framing, background and light. Change only the clothing: the person is {TOP}. "
                            "Close-up portrait, head and shoulders, face fills the frame."))
for n, s in ((1, 1001), (2, 2002)):
    runs.append(dict(id=f"A-{n}", kind="A", seed=s, size=TALL, refs=["P0"], negative=NEG_REF,
                     prompt=f"Picture 1 — {H}: identity (face, hair) of this person; keep the same face and hair. Full-length studio photo of this one person from head to toe, "
                            "standing upright, facing the camera, arms relaxed, the whole body inside the frame with space above the head and below the feet, both shoes fully visible. "
                            f"Outfit: {wear}. Plain neutral grey seamless background, soft even light, photorealistic."))
SPLIT = (f"Picture 1 — face and hair of {H}: use only the identity, do not take clothing from this picture, ignore its background, pose and lighting. "
         f"Picture 2 — the same person {H}: take all clothing and shoes exactly from this picture, ignore its background, pose and lighting.")
VARIANTS = {
    "0": (["P0"], f"Picture 1 — only identity (face, hair) of {H}; ignore its clothing, background, pose and lighting.", vague),   # baseline for 5, S3f only
    "1": (["A"], f"Picture 1 — {H}: identity and clothing of this person, ignore background, pose and lighting.", vague),
    "2": (["P0", "A"], SPLIT, vague),
    "3": (["P1", "A"], SPLIT, vague),
    "4": (["P1", "A"], SPLIT, exact),
    "5": (["P1"], f"Picture 1 — only identity (face, hair) of {H}; ignore its clothing, background, pose and lighting.", vague),
}
for n, s in enumerate((3003, 4004, 5005, 6006), 1):      # seed by seed: a stopped run still gives equal variants
    for i in range(len(vague["frames"])):
        for v, (refs, role, src) in VARIANTS.items():
            f = src["frames"][i]
            if v == "0" and f["key"] != "S3f":
                continue
            assert (wear in f["prompt"]) == (v == "4")
            runs.append(dict(id=f"{f['key']}-v{v}-{n}", kind="frame", frame=f["key"], variant=v, n=n, seed=s, size=TALL, refs=refs,
                             prompt=f"{role} Scene: {f['prompt']}", negative=f["negative"]))
assert len({r["id"] for r in runs}) == len(runs)
doc = {"source": {"book_id": vague["book_id"], "P0_sha256": sha, "clothes": {"prod": vague["heroes"][H]["clothes"], "test": wear}}, "runs": runs}
D = "image-refs-outfit-spike-2/"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for fn in sorted(os.listdir(NODE)):
        if fn.endswith((".py", ".sh", ".json")):
            z.write(os.path.join(NODE, fn), D + fn)
    z.writestr(D + "prompts.json", json.dumps(doc, ensure_ascii=False, indent=1))
    z.writestr(D + "P0.png", portrait)
print(len(runs), "прогонов →", out)
