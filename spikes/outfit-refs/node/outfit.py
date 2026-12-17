#!/usr/bin/env python3
"""Spike outfit-refs: runs on the image node through the HTTP API of the RUNNING ComfyUI.

  python3 outfit.py check   preflight only, changes nothing
  python3 outfit.py run     stage 1 of prompts.json (idempotent), then results.zip
  python3 outfit.py run CFG stage 1 if unfinished, then stage 2 with this cfg (one of "stage2_cfg" in prompts.json)
  python3 outfit.py pack    results.zip only

Installs and restarts NOTHING; neither the worker nor ComfyUI is touched. Downloads only the files listed in "models" of
prompts.json (none in tests 1-5), next to the model of the canonical workflow, and before the first image.
One prompt at a time, and only when the ComfyUI queue is empty: worker jobs go first.
Writes: ./work, ./results.zip and <SUB>/ in ComfyUI input and output. Stdlib only.
Env: COMFY_URL; PICK_P_YURA=b2, PICK_H_SVETLANA=2 and so on — choose the reference candidate by hand.
"""
import hashlib, json, os, shutil, subprocess, sys, threading, time, traceback
import http.client as http_client, struct, urllib.error, urllib.parse, urllib.request, uuid, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.join(HERE, "work")
P = json.load(open(os.path.join(HERE, "prompts.json"), encoding="utf-8"))
SUB = P.get("name", "image-refs-outfit-control")
BASE, ROOT, STATE = None, None, None


def log(m):
    print(f"[{time.strftime('%H:%M:%S', time.gmtime())}] {m}", flush=True)


def find_comfy():
    """(url, root) from the command line of the running `python … main.py` (read only)."""
    out = []
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            a = open(f"/proc/{pid}/cmdline", "rb").read().decode("utf-8", "replace").split("\0")
            exe = os.path.basename(os.readlink(f"/proc/{pid}/exe"))
            main = next((x for x in a[1:4] if os.path.basename(x) == "main.py"), None)
            if not exe.startswith("python") or not main:
                continue
            main = os.path.join(os.readlink(f"/proc/{pid}/cwd"), main)
            if not os.path.isdir(os.path.join(os.path.dirname(main), "comfy")):
                continue
        except OSError:
            continue
        opt = lambda n, d="": next((a[i + 1] if x == n else x.split("=", 1)[1] for i, x in enumerate(a)
                                    if x == n or x.startswith(n + "=")), d)
        out.append((f"http://127.0.0.1:{opt('--port', '8188')}", opt("--baseurl").rstrip("/"), os.path.dirname(main)))
    return out


def http(path, body=None, headers=None, raw=False, timeout=60):
    h = dict(headers or {})
    if body is not None and not isinstance(body, bytes):
        body = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    with urllib.request.urlopen(urllib.request.Request(BASE + path, data=body, headers=h), timeout=timeout) as r:
        d = r.read()
    return d if raw else json.loads(d.decode() or "null")


def connect():
    global BASE, ROOT
    cands = [(os.environ["COMFY_URL"].rstrip("/"), None)] if os.environ.get("COMFY_URL") else []
    for host, prefix, root in find_comfy():
        if cands and cands[0][0] in (host + prefix, host):      # COMFY_URL names a local one: its folder is known too
            cands = [(cands[0][0], root)]
            break
        cands += [(host + prefix, root), (host, root)]
    for url, root in cands:
        BASE = url
        try:
            if "system" in http("/system_stats", timeout=10):
                ROOT = root
                return True
        except Exception:
            pass
    return False


def wf(name):
    return json.load(open(os.path.join(HERE, name), encoding="utf-8"))


def latent_refs(g, n):
    """References bypass the encoder's hidden rescale: it only sees them as pictures (no vae), the latents come from
    VAEEncode -> ReferenceLatent at the file's own size (a multiple of 16). The chain keeps the order of the references."""
    del g["108"]["inputs"]["vae"]
    last = ["108", 0]
    for i in range(1, n + 1):
        g[f"30{i}"] = {"class_type": "VAEEncode", "inputs": {"pixels": [f"20{i}", 0], "vae": ["12", 0]}}
        g[f"31{i}"] = {"class_type": "ReferenceLatent", "inputs": {"conditioning": last, "latent": [f"30{i}", 0]}}
        last = [f"31{i}", 0]
    g["111"]["inputs"]["conditioning"] = last


def model_dir():
    """Folder of the running ComfyUI that holds the workflow's UNet: it is scanned for models and has room planned for them."""
    name = wf("img-qwen-edit-quality.json")["10"]["inputs"]["unet_name"]
    return next((d for d in (f"{ROOT}/models/unet", f"{ROOT}/models/diffusion_models") if ROOT and os.path.isfile(f"{d}/{name}")), None)


def size_of(path):
    return os.path.getsize(path) if os.path.isfile(path) else 0


def models_missing():
    """What prevents the download of "models": folder, ComfyUI too old for the format, disk space."""
    out, d = [], model_dir()
    if not P.get("models"):
        return out
    if not d:
        return ["каталог моделей ComfyUI (рядом с Q4 Edit-2511)"]
    ops = f"{ROOT}/comfy/ops.py"
    if not os.path.isfile(ops) or "full_precision_matrix_mult" not in open(ops, encoding="utf-8").read():
        out.append("поддержка fp8mixed в ComfyUI (comfy/ops.py); ComfyUI не обновляю")
    if not os.access(d, os.W_OK):
        out.append("право записи в " + d)
    todo = [m for m in P["models"] if size_of(f"{d}/{m['name']}") != m["size"]]
    if todo:
        need = P["free_gb"] * 1e9 - sum(size_of(f"{d}/{m['name']}.part") for m in todo)
        free = shutil.disk_usage(d).free
        log(f"место в {d}: свободно {free / 1e9:.1f} ГБ, нужно {max(need, 0) / 1e9:.1f} ГБ")
        if free < need:
            out.append(f"свободное место: есть {free / 1e9:.1f} ГБ, нужно {need / 1e9:.1f} ГБ в {d}")
    return out


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while b := f.read(1 << 24):
            h.update(b)
    return h.hexdigest()


def fetch(m, part):
    """Resumes until the size matches; gives up after 8 attempts in a row that brought nothing."""
    idle, shown = 0, time.time()
    while size_of(part) < m["size"]:
        have = start = size_of(part)
        try:
            req = urllib.request.Request(m["url"], headers={"User-Agent": "model-fetch/1", **({"Range": f"bytes={have}-"} if have else {})})
            with urllib.request.urlopen(req, timeout=60) as r, open(part, "ab" if r.status == 206 else "wb") as f:
                if r.status != 206:
                    have = start = 0
                while b := r.read(1 << 22):
                    f.write(b)
                    have += len(b)
                    if have > m["size"]:
                        raise RuntimeError("файл длиннее ожидаемого")
                    if time.time() - shown > 20:
                        shown = time.time()
                        log(f"    {have / 1e9:.1f} из {m['size'] / 1e9:.1f} ГБ")
        except (OSError, urllib.error.URLError, http_client.HTTPException) as e:
            if getattr(e, "errno", None) == 28:
                raise RuntimeError("кончилось место на диске")
            log(f"    обрыв: {type(e).__name__}: {str(e)[:120]}")
        idle = 0 if size_of(part) > start else idle + 1
        if idle >= 8:
            raise RuntimeError("8 попыток подряд без данных; скачанное сохранено, та же команда продолжит")
        if size_of(part) < m["size"]:
            time.sleep(min(60, 3 * 2 ** idle))


def get_models():
    """Downloads and verifies "models"; the final name appears only after the sha256 matched."""
    d = model_dir()
    for m in P.get("models", []):
        dst, part = f"{d}/{m['name']}", f"{d}/{m['name']}.part"
        for attempt in (1, 2):
            src = dst if size_of(dst) == m["size"] else part
            if src == part:
                if os.path.exists(dst):
                    raise RuntimeError(f"{dst} уже есть, но другого размера; не перезаписываю")
                if size_of(part) > m["size"]:
                    os.remove(part)
                log(f"качаю {m['name']} ({m['size'] / 1e9:.1f} ГБ), уже есть {size_of(part) / 1e9:.1f} ГБ")
                fetch(m, part)
            log(f"проверяю sha256 {m['name']} (1-3 минуты)")
            got = sha256_file(src)
            if got == m["sha256"]:
                if src == part:
                    os.rename(part, dst)
                log("    размер и sha256 совпали с Hugging Face")
                break
            if src == dst:
                raise RuntimeError(f"{dst}: sha256 не совпал ({got}); не удаляю, решите сами")
            os.remove(part)
            log("    sha256 не совпал, " + ("качаю заново" if attempt == 1 else "остановка"))
        else:
            raise RuntimeError("sha256 не совпал дважды")
        for _ in range(10):      # ComfyUI rescans a folder when its mtime changes
            seen = http("/object_info/UNETLoader")["UNETLoader"]["input"]["required"]["unet_name"]
            if m["name"] in (seen[0] if isinstance(seen[0], list) else seen[1]["options"]):
                break
            time.sleep(2)
        else:
            raise RuntimeError(f"ComfyUI не видит {m['name']} без перезапуска; перезапуск не делаю")


def check():
    """List of what is missing; [] — everything is in place."""
    if not connect():
        return ["ComfyUI не найден или не отвечает на /system_stats (можно задать COMFY_URL)"]
    miss, infos = [], {}
    try:
        import numpy, PIL  # noqa: F401  the waist crop
    except ImportError as e:
        miss.append(f"модуль Python {e.name}")
    for f in ("img-qwen-image-portrait.json", "img-qwen-edit-quality.json"):
        for n in wf(f).values():
            c = n["class_type"]
            if c not in infos:
                try:
                    infos[c] = (http("/object_info/" + c) or {}).get(c)
                except urllib.error.HTTPError:
                    infos[c] = None
                if not infos[c]:
                    miss.append("узел " + c)
            for k, v in n["inputs"].items():
                if c == "LoadImage" or not infos[c] or not isinstance(v, str):
                    continue
                s = next((sec[k] for sec in (infos[c].get("input") or {}).values() if isinstance(sec, dict) and k in sec), None)
                opts = s[0] if s and isinstance(s[0], list) else (s[1].get("options") if s and s[0] == "COMBO" and len(s) > 1 else None)
                if opts is not None and v not in opts:
                    miss.append(f"{c}.{k} = {v}")
    if any(r.get("ref_mode") == "latent" for r in P["runs"]):
        for c, need in (("VAEEncode", {"pixels", "vae"}), ("ReferenceLatent", {"conditioning", "latent"})):
            try:
                i = ((http("/object_info/" + c) or {}).get(c) or {}).get("input") or {}
            except urllib.error.HTTPError:
                i = {}
            if not need <= {k for sec in i.values() if isinstance(sec, dict) for k in sec}:
                miss.append("узел " + c)
    if ROOT:
        te = [x.lower() for d in ("clip", "text_encoders") if os.path.isdir(f"{ROOT}/models/{d}") for x in os.listdir(f"{ROOT}/models/{d}")]
        if not any("mmproj" in x and "qwen2.5-vl-7b-instruct" in x for x in te):
            miss.append("mmproj энкодера Qwen2.5-VL (models/clip)")
        if not os.path.isfile(f"{ROOT}/models/facedetection/face_detection_yunet_2023mar.onnx"):
            miss.append("YuNet models/facedetection/face_detection_yunet_2023mar.onnx")
    for c in {"UNETLoader"} if P.get("models") else ():
        try:
            ok = bool((http("/object_info/" + c) or {}).get(c))
        except urllib.error.HTTPError:
            ok = False
        if not ok:
            miss.append("узел " + c)
    return sorted(set(miss + models_missing()))


def png_meta(buf):
    pos = 8
    while pos + 12 <= len(buf):
        n, t = struct.unpack(">I4s", buf[pos:pos + 8])
        if t == b"tEXt":
            k, _, v = buf[pos + 8:pos + 8 + n].partition(b"\0")
            if k == b"animastor":
                return json.loads(v.decode("latin1"))
        pos += 12 + n
    return {}


def bottom_clear(path, right_half=False):
    """Is the bottom 1.5 % strip plain background (feet inside the frame)? None without PIL.
    Sheet C: only the right half, the shoulders of the close-up always reach the edge."""
    try:
        from PIL import Image
        import numpy as np
        a = np.asarray(Image.open(path).convert("L"), dtype="float32")
        strip = a[int(a.shape[0] * 0.985):, a.shape[1] * 11 // 20 if right_half else 0:]
        return bool(abs(np.diff(strip.mean(axis=0))).max() < 12 and strip.std() < 22)
    except Exception:
        return None


def upload(path, name):
    b = "----s" + uuid.uuid4().hex
    parts = b"".join(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
                     for k, v in (("subfolder", SUB), ("type", "input"), ("overwrite", "true")))
    parts += (f'--{b}\r\nContent-Disposition: form-data; name="image"; filename="{name}"\r\nContent-Type: image/png\r\n\r\n').encode()
    parts += open(path, "rb").read() + f"\r\n--{b}--\r\n".encode()
    r = http("/upload/image", parts, {"Content-Type": "multipart/form-data; boundary=" + b})
    return f"{r['subfolder']}/{r['name']}" if r.get("subfolder") else r["name"]


def queue_len():
    q = http("/queue")
    return len(q.get("queue_running") or []) + len(q.get("queue_pending") or [])


VRAM = []


def vram_loop():
    while True:
        try:
            o = subprocess.run(["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                               capture_output=True, text=True, timeout=10).stdout.split()
            VRAM.append((time.time(), int(o[0])))
        except Exception:
            pass
        time.sleep(1)


def execute(graph, rec, out_png):
    t = time.time()
    while queue_len() and time.time() - t < 3600:
        time.sleep(3)
    rec["waited_queue_s"] = round(time.time() - t, 1)
    t0 = time.time()
    pid = http("/prompt", {"prompt": graph, "client_id": SUB})["prompt_id"]
    hist = None
    while hist is None:
        if time.time() - t0 > 3600:
            raise RuntimeError("нет результата за 60 мин, prompt_id " + pid)
        time.sleep(1)
        h = (http("/history/" + pid) or {}).get(pid)
        if h and (h.get("status") or {}).get("status_str") in ("success", "error"):
            hist = h
    msgs = {m[0]: m[1] for m in hist["status"].get("messages", [])}
    if "execution_error" in msgs:
        e = msgs["execution_error"]
        raise RuntimeError(f"{e.get('node_type')}: {e.get('exception_message')}")
    a, b = msgs["execution_start"]["timestamp"] / 1000, msgs["execution_success"]["timestamp"] / 1000
    rec.update(exec_s=round(b - a, 2), vram_peak_mib=max((v for ts, v in VRAM if a - 1 <= ts <= b + 1), default=None))
    im = hist["outputs"]["1008" if "1008" in graph else "1012"]["images"][0]
    buf = http("/view?" + urllib.parse.urlencode({"filename": im["filename"], "subfolder": im.get("subfolder", ""), "type": "output"}), raw=True)
    with open(out_png, "wb") as f:
        f.write(buf)
    rec["check"] = png_meta(buf).get("check") or {"error": "нет tEXt animastor"}
    rec["bottom_clear"] = bottom_clear(out_png, False)


def faces(rec):
    return (rec.get("check") or {}).get("faces") or []


def ref_problems(rec):
    """Automatic check of a reference: one face; portrait — the face is large, A — the feet are inside the frame."""
    f, out = faces(rec), []
    if len(f) != 1:
        out.append(f"лиц {len(f)}, нужно 1")
    elif rec["kind"] != "A" and f[0]["share"] < 0.30:
        out.append(f"лицо {100 * f[0]['share']:.0f} %, нужно 30 %")
    if rec["kind"] == "A" and rec.get("bottom_clear") is False:
        out.append("фигура касается нижнего края")
    return out


def teeth(path, box):
    """Share of bright colourless pixels around the mouth: only ranks candidates of one hero, no threshold."""
    from PIL import Image
    import numpy as np
    x, y, w, h = box
    a = np.asarray(Image.open(path).convert("HSV").crop((int(x + .25 * w), int(y + .68 * h), int(x + .75 * w), int(y + .90 * h))), dtype="float32")
    return round(float(((a[..., 1] < 70) & (a[..., 2] > 165)).mean()), 3)


def waist(rid):
    """A-<hero>-<n> cropped from above the head to the waist (4.6 face heights), 3:4, upscaled to the frame size."""
    from PIL import Image
    src, dst = img(rid), img("W-" + rid)
    x, y, w, h = faces(STATE[rid])[0]["box"]
    im = Image.open(src).convert("RGB")
    top, bottom = max(0.0, y - 0.45 * h), min(float(im.height), y + 4.6 * h)
    cw = min(0.75 * (bottom - top), im.width)
    left = min(max(0.0, x + w / 2 - cw / 2), im.width - cw)
    im.crop(tuple(round(v) for v in (left, top, left + cw, bottom))).resize((768, 1024), Image.LANCZOS).save(dst)
    return "W-" + rid


def pick(R, g):
    """"P-yura", "A-yura", "H-yura" (A-hi) — the best candidate; "W-A-yura", "W-H-yura" — the waist crop of the chosen one
    ("W-yura" is the old name of "W-A-yura")."""
    if g in R:      # an exact id
        return g
    if g.startswith("W-"):
        return waist(pick(R, g[2:] if "-" in g[2:] else "A-" + g[2:]))
    c = [r for r in R.values() if r["id"].startswith(g + "-") and r.get("ok")]
    if not c:
        raise RuntimeError("нет референса " + g)
    forced = os.environ.get("PICK_" + g.replace("-", "_").upper())
    if forced:
        return next(r for r in c if r["id"] == f"{g}-{forced}")["id"]
    return min(c, key=lambda r: (len(r["problems"]), r.get("teeth") or 0))["id"]      # a tie keeps the first


def img(rid):
    return os.path.join(WORK, "images", rid + ".png")


def given(R):
    """References of an earlier test shipped in the zip (given/<id>.png): used as they are, not generated again."""
    for rec in P.get("given", []):
        buf = open(os.path.join(HERE, "given", rec["id"] + ".png"), "rb").read()
        if hashlib.sha256(buf).hexdigest() != rec["sha256"]:
            raise SystemExit(f"СТОП: given/{rec['id']}.png повреждён, загрузите архив заново")
        with open(img(rec["id"]), "wb") as f:
            f.write(buf)
        R[rec["id"]] = dict(rec, given=True)


def encoder_source():
    """Text of the installed edit encoder (read only): shows to what area it rescales the references."""
    try:
        s = open(os.path.join(ROOT, "comfy_extras", "nodes_qwen.py"), encoding="utf-8").read()
        return s[s.index("class TextEncodeQwenImageEditPlus"):][:4000]
    except Exception as e:
        return f"не прочитан: {type(e).__name__}"


def run(cfg2=None):
    global STATE
    allowed = [float(c) for c in P.get("stage2_cfg", [])]
    if cfg2 is not None and cfg2 not in [x for c in allowed for x in (str(c), f"{c:g}")]:
        log(f"СТОП: cfg вариантов 4 и 5 — одно из {', '.join(map(str, allowed))}, получено {cfg2}")
        return 2
    todo = [dict(r, cfg=float(cfg2)) if r.get("stage") == 2 else r for r in P["runs"] if cfg2 or r.get("stage") != 2]
    miss = check()
    if miss:
        log("СТОП, не хватает:\n  - " + "\n  - ".join(miss))
        return 3
    try:
        get_models()
    except Exception as e:
        log(f"СТОП до первой генерации: {type(e).__name__}: {e}")
        return 4
    for d in ("images", "workflows-sent"):
        os.makedirs(os.path.join(WORK, d), exist_ok=True)
    sp = os.path.join(WORK, "state.json")
    S = json.load(open(sp, encoding="utf-8")) if os.path.exists(sp) else {"runs": {}}
    R = STATE = S["runs"]
    S["system_stats"] = http("/system_stats")
    (S["system_stats"].get("system") or {}).pop("argv", None)
    log("карта: " + "; ".join(d.get("name", "?") for d in S["system_stats"].get("devices", [])))
    S["encoder_source"] = encoder_source()
    given(R)
    threading.Thread(target=vram_loop, daemon=True).start()
    ups, fails = {}, 0
    for i, r in enumerate(todo, 1):
        rid = r["id"]
        rec = {k: r[k] for k in ("id", "kind", "seed", "size", "prompt", "negative")}
        rec.update({k: r[k] for k in ("frame", "variant", "n", "cfg", "ref_mode", "stage", "unet", "group") if k in r})
        try:
            refs = [pick(R, g) for g in r["refs"]]
            rec["refs"] = refs
            rec["ref_sha"] = [hashlib.sha256(open(img(x), "rb").read()).hexdigest() for x in refs]
            old = R.get(rid) or {}
            if old.get("ok") and old.get("ref_sha") == rec["ref_sha"] and all(old.get(k) == r.get(k) for k in ("prompt", "negative", "cfg", "ref_mode", "size", "seed", "unet")) and os.path.exists(img(rid)):
                log(f"{rid}: уже готово")
                continue
            if not refs:
                g = wf("img-qwen-image-portrait.json")
                g["108"]["inputs"]["text"], g["109"]["inputs"]["text"] = r["prompt"], r["negative"]
                g["1012"]["inputs"]["filename_prefix"] = f"{SUB}/{rid}"
            else:
                g = wf("img-qwen-edit-quality.json")
                g["108"]["inputs"]["prompt"], g["109"]["inputs"]["prompt"] = r["prompt"], r["negative"]
                g["1008"]["inputs"]["filename_prefix"] = f"{SUB}/{rid}"
                for x in refs:
                    if x not in ups:
                        ups[x] = upload(img(x), x + ".png")
                g["201"]["inputs"]["image"] = ups[refs[0]]
                if len(refs) == 2:
                    g["202"]["inputs"]["image"] = ups[refs[1]]
                else:
                    del g["202"], g["108"]["inputs"]["image2"]
                if r.get("ref_mode") == "latent":
                    from PIL import Image
                    rec["ref_size"] = [list(Image.open(img(x)).size) for x in refs]
                    if any(v % 16 for s in rec["ref_size"] for v in s):
                        raise RuntimeError(f"реф не кратен 16: {rec['ref_size']}")
                    latent_refs(g, len(refs))
            if r.get("unet"):
                g["10"] = {"class_type": "UNETLoader", "inputs": {"unet_name": r["unet"], "weight_dtype": "default"}}
            g["110"]["inputs"].update(width=r["size"][0], height=r["size"][1])
            g["120"]["inputs"]["seed"] = r["seed"]
            g["120"]["inputs"]["cfg"] = r.get("cfg", g["120"]["inputs"]["cfg"])
            json.dump(g, open(os.path.join(WORK, "workflows-sent", rid + ".json"), "w"), ensure_ascii=False, indent=1)
            log(f"{i}/{len(todo)} {rid}  cfg {g['120']['inputs']['cfg']}  {r.get('unet', 'Q4')[-21:]}  рефы: {', '.join(refs) or '—'}{' (свои латенты)' if r.get('ref_mode') else ''}")
            execute(g, rec, img(rid))
            rec["ok"] = True
            if r["kind"] != "frame":
                rec["problems"] = ref_problems(rec)
                if r["kind"] == "portrait" and faces(rec):
                    rec["teeth"] = teeth(img(rid), faces(rec)[0]["box"])
            log(f"    {rec['exec_s']} с, VRAM {rec['vram_peak_mib']} МиБ, лиц {len(faces(rec))}"
                + (f", замечания: {'; '.join(rec['problems'])}" if rec.get("problems") else ""))
        except urllib.error.HTTPError as e:
            rec.update(ok=False, error=f"HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:2000]}")
        except Exception as e:
            rec.update(ok=False, error=f"{type(e).__name__}: {e}", trace=traceback.format_exc()[-1500:])
        R[rid] = rec
        json.dump(S, open(sp + ".tmp", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        os.replace(sp + ".tmp", sp)
        if not rec["ok"]:
            fails += 1
            log(f"    ОШИБКА {rec['error']}")
            if fails >= 3 and not any(x.get("ok") and not x.get("given") for x in R.values()):
                log("СТОП: три ошибки подряд в начале, дальше нет смысла")
                break
        elif rec["check"].get("error"):
            log(f"СТОП: проверка лица на ноде не работает: {rec['check']['error']}")
            fails += 1
            break
    S["summary"] = {"failed": [k for k, v in R.items() if not v.get("ok")], "finished_utc": time.strftime("%FT%TZ", time.gmtime())}
    json.dump(S, open(sp, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    pack()
    log("ГОТОВО" if not fails else f"ЗАКОНЧЕНО с ошибками: {fails}. Повторная та же команда доделает недостающее")
    return 1 if fails else 0


def pack():
    out = os.path.join(HERE, "results.zip")
    with zipfile.ZipFile(out + ".part", "w", zipfile.ZIP_STORED) as z:
        for root, _, fs in os.walk(WORK):
            for fn in sorted(fs):
                z.write(os.path.join(root, fn), os.path.relpath(os.path.join(root, fn), WORK))
        z.write(os.path.join(HERE, "prompts.json"), "prompts.json")
        z.write(os.path.abspath(__file__), "outfit.py")
    os.replace(out + ".part", out)
    log(f"результат: {out} ({os.path.getsize(out) >> 20} МиБ)")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "check":
        m = check()
        print("ComfyUI:", "отвечает" if BASE and not (m and m[0].startswith("ComfyUI")) else "нет")
        print("всё на месте" if not m else "СТОП, не хватает:\n  - " + "\n  - ".join(m))
        sys.exit(3 if m else 0)
    sys.exit(run(*sys.argv[2:3]) if cmd == "run" else (pack() or 0) if cmd == "pack" else (print(__doc__) or 2))
