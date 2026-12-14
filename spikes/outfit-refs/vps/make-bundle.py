#!/usr/bin/env python3
"""raw.json (build-prompts.cjs) + the pinned portrait → prompts.json and the zip for the node.
  python3 vps/make-bundle.py raw.json <pinned portrait.png> <sha256 of the portrait> out.zip
The zip holds book data (prompts, portrait), so it is NOT committed: the repo is public."""
import hashlib, json, os, re, sys, zipfile

raw_p, portrait_p, sha, out = sys.argv[1:5]
raw = json.load(open(raw_p, encoding="utf-8"))
NODE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "node")
portrait = open(portrait_p, "rb").read()
assert hashlib.sha256(portrait).hexdigest() == sha, "портрет не равен закреплённому"

TALL, WIDE = [768, 1024], [1248, 832]
NEG_REF = "cropped, feet out of frame, bare feet, several people, text, caption, watermark, frame, border, blurry, low quality, artifacts"
STUDIO = "Plain neutral grey seamless background, soft even light, photorealistic."


def outfit(h):
    c = raw["heroes"][h]["clothes"].strip().rstrip(" .;:!?")
    # the look may not mention footwear at all; then only its presence is asked for
    return c if re.search(r"shoe|boot|sneaker|sandal|loafer|footwear", c, re.I) else c + ", plain matching shoes"


def ref_prompt(kind, h):
    same = f"Picture 1 — {h}: identity (face, hair) of this person; keep the same face and hair."
    if kind == "A":
        return (f"{same} Full-length studio photo of this one person from head to toe, standing upright, facing the camera, arms relaxed, "
                f"the whole body inside the frame with space above the head and below the feet, both shoes fully visible. Outfit: {outfit(h)}. {STUDIO}")
    if kind == "B":
        return (f"{same} Three-quarter studio photo of this one person from the head down to the knees, standing upright, facing the camera, arms relaxed. "
                f"Outfit: {outfit(h)}. {STUDIO}")
    return (f"{same} Character reference sheet of this ONE person on a single wide canvas. Left half: large close-up of the face, head and shoulders. "
            f"Right half: the same person in full length from head to toe, standing, facing the camera, both shoes fully visible, space below the feet. "
            f"The same face, hair and outfit on both sides. Outfit: {outfit(h)}. One continuous background, no text, no captions, no borders, no dividing line. {STUDIO}")


ROLE = {  # A and C: wording of the task; portrait: ADR §4.2
    "portrait": "only identity (face, hair) of {h}; ignore its clothing, background, pose and lighting.",
    "A": "{h}: identity and clothing of this person, ignore background, pose and lighting.",
    "C": "{h}: character reference sheet of ONE person: left is a face close-up, right is the same person full body (outfit, shoes); "
         "use identity and clothing, ignore layout, background, pose and lighting.",
}
VARIANTS = {1: {"0": ["portrait"], "1": ["portrait", "A"], "2": ["C"]}, 2: {"0": ["portrait"], "1": ["A"], "2": ["C"]}}

runs = [dict(id=f"P-svetlana-{n}", kind="portrait", hero="svetlana", seed=s, size=TALL, refs=[],
             prompt=raw["heroes"]["svetlana"]["portrait_prompt"], negative="blurry, low quality, artifacts") for n, s in ((1, 1001), (2, 2002))]
for kind in "ABC":
    for h in ("yura", "svetlana"):
        for n, s in ((1, 1001), (2, 2002)):
            runs.append(dict(id=f"{kind}-{h}-{n}", kind=kind, hero=h, seed=s, size=WIDE if kind == "C" else TALL,
                             refs=[["portrait", h]], prompt=ref_prompt(kind, h), negative=NEG_REF))
for f in raw["frames"]:
    for v, kinds in VARIANTS[len(f["heroes"])].items():
        refs = [[k, h] for h in f["heroes"] for k in kinds]
        roles = " ".join(f"Picture {i} — " + ROLE[k].format(h=h) for i, (k, h) in enumerate(refs, 1))
        for n, s in ((1, 3003), (2, 4004)):
            runs.append(dict(id=f"{f['key']}-v{v}-{n}", kind="frame", frame=f["key"], variant=v, seed=s, size=TALL, refs=refs,
                             prompt=f"{roles} Scene: {f['prompt']}", negative=f["negative"]))
assert max(len(r["refs"]) for r in runs) == 2 and len({r["id"] for r in runs}) == len(runs)
doc = {"source": {"book_id": raw["book_id"], "portrait_yura_sha256": sha, "heroes": raw["heroes"]}, "runs": runs}
D = "image-refs-outfit-spike/"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for fn in sorted(os.listdir(NODE)):
        if fn.endswith((".py", ".sh", ".json")):
            z.write(os.path.join(NODE, fn), D + fn)
    z.writestr(D + "prompts.json", json.dumps(doc, ensure_ascii=False, indent=1))
    z.writestr(D + "yura-portrait.png", portrait)
print(len(runs), "прогонов →", out)
