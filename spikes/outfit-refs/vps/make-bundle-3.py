#!/usr/bin/env python3
"""Control run "only reference A" → zip for the node.
  python3 vps/make-bundle-3.py full.json noshoes.json out.zip
full.json / noshoes.json — prompts of two TEST copies of the book: exact clothes with and without the shoes.
The zip holds book data, so it is NOT committed: the repo is public."""
import json, os, sys, zipfile

full, bare = (json.load(open(p, encoding="utf-8")) for p in sys.argv[1:3])
out = sys.argv[3]
NODE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "node")
TALL = [768, 1024]
TOP = "shoulders covered by a plain dark crew-neck top"
CALM = "neutral calm expression, closed mouth"
BG = "neutral grey background, soft even light"
NEG_P = "smile, teeth, open mouth, bare shoulders, blurry, low quality, artifacts"
NEG_A = "smile, teeth, cropped, feet out of frame, bare feet, several people, text, caption, watermark, frame, border, blurry, low quality, artifacts"
clothes = lambda src, h: src["heroes"][h]["clothes"].strip().rstrip(".")
runs = []
for h in ("yura", "svetlana"):
    app = full["heroes"][h]["appearance"].strip().rstrip(" .;:!?")
    for key, text in (("a", f"close-up portrait, head and shoulders, {TOP}, {CALM}, face fills the frame, {BG}"),        # the suffix of prod + two phrases
                      ("b", f"tight close-up portrait, the face fills most of the frame, {CALM}, {TOP}, {BG}")):
        for n, s in ((1, 1001), (2, 2002)):
            runs.append(dict(id=f"P-{h}-{key}{n}", kind="portrait", seed=s, size=TALL, refs=[], prompt=f"{app}, {text}", negative=NEG_P))
for h in ("yura", "svetlana"):
    for n, s in ((1, 1001), (2, 2002)):
        runs.append(dict(id=f"A-{h}-{n}", kind="A", seed=s, size=TALL, refs=[f"P-{h}"], negative=NEG_A,
                         prompt=f"Picture 1 — {h}: identity (face, hair) of this person; keep the same face, hair and neutral expression, closed mouth. "
                                "Full-length studio photo of this one person from head to toe, standing upright, facing the camera, arms relaxed, the whole body inside the frame "
                                "with space above the head and below the feet, both shoes fully visible. "
                                f"Outfit: {clothes(full, h)}. Plain neutral grey seamless background, soft even light, photorealistic."))
PLAN = {  # (begin, end) of the prompt in variants 2 and 3
    "CU": ("Close-up shot: the face of yura fills half of the frame.", "Close-up shot, framed on the face and shoulders."),
    "MD": ("Waist-up medium shot of yura.", "Waist-up medium shot, the frame ends at the waist."),
    "MS": ("Waist-up medium shot of yura.", "Waist-up medium shot, the frame ends at the waist."),
    "FL": ("Full-length shot of yura.", "Full-length shot, the whole body from head to shoes."),
    "DL": ("Waist-up medium shot of two people, yura and svetlana.", "Waist-up medium shot of both, the frame ends at the waist."),
}
role = lambda i, h: f"Picture {i} — {h}: identity and clothing of this person, ignore background, pose and lighting."
for n, s in enumerate((3003, 4004, 5005, 6006), 1):      # seed by seed: a stopped run still gives equal variants
    for i, f in enumerate(full["frames"]):
        for v in "123":
            k, hs = f["key"], f["heroes"]
            if (k == "DL" and v == "1") or (k == "FL" and v == "3"):      # FL-3 would be the same input as FL-2
                continue
            src = (full if v == "1" or k == "FL" else bare)["frames"][i]
            assert all(clothes(full if v == "1" or k == "FL" else bare, h) in src["prompt"] for h in hs)
            roles = " ".join(role(j, h) for j, h in enumerate(hs, 1))
            body = f"{roles} Scene: {src['prompt']}"
            if v != "1":
                body = f"{PLAN[k][0]} {body}. {PLAN[k][1]}"
            runs.append(dict(id=f"{k}-v{v}-{n}", kind="frame", frame=k, variant=v, n=n, seed=s, size=TALL,
                             refs=[("W-" if v == "3" else "A-") + h for h in hs], prompt=body, negative=src["negative"]))
assert len({r["id"] for r in runs}) == len(runs) and max(len(r["refs"]) for r in runs) == 2
doc = {"source": {"book_id": full["book_id"], "clothes": {h: [clothes(full, h), clothes(bare, h)] for h in full["heroes"]}}, "runs": runs}
D = "image-refs-outfit-control/"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for fn in sorted(os.listdir(NODE)):
        if fn.endswith((".py", ".sh", ".json")):
            z.write(os.path.join(NODE, fn), D + fn)
    z.writestr(D + "prompts.json", json.dumps(doc, ensure_ascii=False, indent=1))
print(len(runs), "прогонов →", out)
