// ======================================================
// image/reference-frame — a frame of a book with image_profile=reference
// (animastor-docs architecture/IMAGE_REFERENCES.md §4, Р20–Р25)
// ======================================================
// Qwen-Image-Edit 2511 with 0–2 references: the look reference A (wide shots) or its waist
// crop A-waist (all the others) of the heroes of the frame. The portrait never goes into a
// frame. Prompt = plan line, one role line per picture, «Scene: …» (the sections of the
// assembly profile qwen-image-edit), plan line again.
//
// Pure: no disk, no PG. Which file a (hero, look) uses is answered by the caller
// (`refOf(heroId, lookId, 'full'|'waist')` → {file,path,sha256,bytes} | {reason}).
// The passport profile does not come here (image/iu-workflow.js, unchanged).

'use strict';

const crypto = require('crypto');
const provider = require('@animastor/generation').comfyuiProvider;
const assemblyProfile = require('@animastor/generation').promptProfiles.assemblyProfile;
const { passportHeroes } = require('@animastor/vbook-runtime/heroes.cjs');
const { resolveHeroLook } = require('@animastor/vbook-runtime/looks.cjs');
const promptBuilder = require('./prompt-builder');
const pageTextMode = require('./page-text-mode');
const genTargets = require('../orchestration-v2/gen-targets');

const WORKFLOW_OF_MODE = Object.freeze({ quality: 'img-qwen-edit-quality', draft: 'img-qwen-edit-draft' });
const FRAME_MODEL = 'qwen-image-edit-2511-Q4_K_M';
const MAX_REFS = 2;                                   // Р1: a third reference breaks the frame
const DEFAULT_CROWD_NEGATIVE = 'other people, crowd';

// ── shot classes (§4.1, §4.2) ────────────────────────────────────────────
const SHOT_CLASS = Object.freeze({
    wide: 'full', full: 'full', long: 'full', 'full length': 'full', 'full body': 'full',
    'extreme wide': 'full', establishing: 'full', environment: 'full',
    close: 'close', 'close up': 'close', closeup: 'close', 'extreme close': 'close', 'extreme close up': 'close', reaction: 'close',
    medium: 'medium', 'medium close': 'medium', 'medium close up': 'medium', 'medium wide': 'medium',
    detail: 'detail',
});

/** full | medium | close | detail of image.shot; none → full (the prompt says «wide shot»), unknown → medium. */
function shotClass(shot) {
    const s = String(shot == null ? '' : shot).toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/ shot$/, '');
    return s ? SHOT_CLASS[s] || 'medium' : 'full';
}

const COUNT_WORD = { 2: 'two', 3: 'three', 4: 'four', 5: 'five' };
const listNames = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);

/** The plan lines: {start, end}; empty strings for a frame without heroes and for a detail. */
function planLines(cls, heroes) {
    const n = heroes.length;
    if (!n || cls === 'detail') return { start: '', end: '' };
    const who = n === 1 ? heroes[0] : `${COUNT_WORD[n] || n} people, ${listNames(heroes)}`;
    const all = n === 2 ? 'both' : 'all of them';
    if (cls === 'close') {
        return n === 1
            ? { start: `Close-up shot: the face of ${who} fills half of the frame.`, end: 'Close-up shot, framed on the face and shoulders.' }
            : { start: `Close-up shot of ${who}.`, end: `Close-up shot of ${all}, framed on the faces and shoulders.` };
    }
    if (cls === 'medium') {
        return { start: `Waist-up medium shot of ${who}.`, end: `Waist-up medium shot${n === 1 ? '' : ` of ${all}`}, the frame ends at the waist.` };
    }
    return {
        start: `Full-length shot of ${who}.`,
        end: n === 1 ? 'Full-length shot, the whole body from head to shoes.' : `Full-length shot of ${all}, the whole bodies from head to shoes.`,
    };
}

const roleLine = (i, hero) => `Picture ${i} — ${hero}: identity and clothing of this person, ignore background, pose and lighting.`;

// ── footwear (Р23): named only in a full-length frame ────────────────────
const FOOTWEAR = new RegExp(
    '\\b(?:shoes?|footwear|boots?|bootees?|sneakers?|trainers|loafers?|sandals?|heels|slippers?|flats|moccasins?|oxfords?|brogues?|pumps|'
    + 'stilettos?|clogs?|galoshes|wellingtons|espadrilles?|flip[-\\s]flops|socks|barefoot)\\b(?!-)'
    + '|(?:туфл|ботин|ботил|сапог|сапож|кроссов|босонож|сандал|тапоч|тапк|лофер|балетк|валенк|галош|мокасин|обув|босик|босой|босая)'
    + '|(?<![а-яё])(?:кед(?:ы|ах|ами)|носк(?:и|ах|ами))(?![а-яё])', 'iu');
const JOINERS = /(\s+(?:and|with|tucked\s+into|tucked\s+in|и|с|со|заправлен[а-я]*\s+в)\s+)/iu;

/** The clothes line without its footwear: split by commas / «and» / «with» / «tucked into». */
function withoutFootwear(clothes) {
    const out = [];
    for (const piece of String(clothes == null ? '' : clothes).split(/[,;]+/)) {
        const t = piece.split(JOINERS);             // [part, joiner, part, joiner, part …]
        let kept = '';
        let dropped = false;
        for (let i = 0; i < t.length; i += 2) {
            const joiner = i ? t[i - 1] : '';
            // «leather boots with brass buckles»: what belongs to the shoes goes with them
            if (FOOTWEAR.test(t[i]) || (dropped && /with|со?(?=\s|$)/iu.test(joiner))) { dropped = true; continue; }
            kept += kept ? joiner + t[i] : t[i];
            dropped = false;
        }
        kept = kept.trim().replace(/^(?:and|with|и)\s+/iu, '');
        if (kept) out.push(kept);
    }
    return out.join(', ').replace(/[\s.;:!?]+$/, '');
}

// ── «only the heroes are in the frame» (Р24) ─────────────────────────────
// A word that may mean a person who is not one of the references. In doubt the line
// «other people, crowd» is not added — it would remove people the scene asks for.
const PEOPLE = new RegExp(
    '\\b(?:crowd(?:s|ed)?|people|persons?|passers?-?by|bystanders?|pedestrians?|strangers?|onlookers?|spectators?|audience|visitors?|guests?|'
    + 'customers?|clients?|patients?|passengers?|tourists?|residents?|locals?|villagers?|townsfolk|citizens?|workers?|colleagues?|employees|staff|'
    + 'soldiers?|troops|guards?|officers?|police(?:m[ae]n)?|warriors?|army|squad|patrol|protest[eo]rs?|demonstrators?|rioters|mob|'
    + 'm[ae]n|wom[ae]n|boys?|girls?|child(?:ren)?|kids?|bab(?:y|ies)|teenagers?|students?|teachers?|doctors?|nurses?|waiters?|waitress(?:es)?|servants?|maids?|'
    + 'drivers?|sailors?|merchants?|peasants?|monks?|priests?|prisoners?|bodies|corpses?|dancers?|musicians?|silhouettes?|figures?|someone|somebody|others|'
    + 'everyone|everybody|group|couple|family|friends?|enem(?:y|ies)|procession|queue|team|neighbou?rs?|parents?|mother|father|brother|sister|son|daughter|wife|husband)\\b'
    + '|(?:толп|люд(?:и|ей|ям|ьми|ях)|прохож|зевак|солдат|военн|охранник|полицейск|мужчин|женщин|мальчик|девочк|девушк|парн|дет(?:и|ей|ям)|ребен|ребён|'
    + 'гост(?:и|ей)|посетител|зрител|пассажир|рабоч|коллег|незнаком|силуэт|фигур|кто-то|групп|семь|друз)', 'iu');

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Does the text of the frame name somebody besides `heroIds`? (words for people, another hero of the book) */
function namesOtherPeople(text, book, heroIds) {
    const t = String(text || '').normalize('NFC');
    if (!t.trim()) return false;
    if (PEOPLE.test(t)) return true;
    const inFrame = new Set(heroIds);
    for (const h of (book && Array.isArray(book.heroes) ? book.heroes : [])) {
        if (!h || typeof h.id !== 'string' || inFrame.has(h.id)) continue;
        const names = [h.id, h.id.replace(/_/g, ' '), h.name, ...(Array.isArray(h.aliases) ? h.aliases : [])]
            .filter((x) => typeof x === 'string' && x.trim().length >= 3);
        if (names.some((x) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(x.trim())}(?![\\p{L}\\p{N}_])`, 'iu').test(t))) return true;
    }
    return false;
}

// ── the two main heroes of a crowded frame (Р15) ─────────────────────────
const FRAME_COUNTS = new WeakMap();
/** hero id → number of image units whose unit.state names the hero (whole book, once per loaded book). */
function frameCounts(book, collectScenes, collectUnits) {
    if (FRAME_COUNTS.has(book)) return FRAME_COUNTS.get(book);
    const counts = new Map();
    for (const s of collectScenes(book) || []) {
        const payload = s && (s.payload || s.scene);
        if (!payload) continue;
        for (const u of collectUnits(payload) || []) {
            for (const id of new Set(promptBuilder.resolveFrameParticipants(payload, u))) counts.set(id, (counts.get(id) || 0) + 1);
        }
    }
    FRAME_COUNTS.set(book, counts);
    return counts;
}

// ── seed (§4.3) ──────────────────────────────────────────────────────────
/** uint53(sha256("iu-seed/1:<book>:<unit>:<n>")) — the first 53 bits, a safe integer. */
function frameSeed(bookId, unitKey, n = 0) {
    const h = crypto.createHash('sha256').update(`iu-seed/1:${bookId}:${unitKey}:${n}`).digest();
    return Number(h.readBigUInt64BE(0) >> 11n);
}

// ── workflow ─────────────────────────────────────────────────────────────
/** Remove a node and every input that points at it (an unused LoadImage of the template). */
function dropNode(workflow, nodeId) {
    delete workflow[nodeId];
    for (const node of Object.values(workflow)) {
        for (const [k, v] of Object.entries(node.inputs || {})) if (Array.isArray(v) && String(v[0]) === String(nodeId)) delete node.inputs[k];
    }
}

/** worker-side input name of a reference: content-addressed (§4.1) */
const inputName = (sha) => `iref_${String(sha).slice(0, 32)}.png`;

/** Put the reference file names into the LoadImage nodes of an edit workflow; spare nodes go. */
function applyReferences(workflow, workflowName, names) {
    const b = provider.getBinding(workflowName, 'sourceImages');
    const slots = (b && b.bindings) || [];
    if (names.length > slots.length) throw new Error(`workflow ${workflowName}: ${names.length} references, ${slots.length} slots`);
    provider.applyValue(workflow, workflowName, 'sourceImages', names);
    for (const s of slots.slice(names.length)) dropNode(workflow, s.nodeId);
}

function loadEditWorkflow(name) {
    const wf = provider.loadWorkflow(name);
    if (!wf || !provider.getConnector(name)) throw Object.assign(new Error(`workflow ${name} (or its connector) is not loaded`), { code: 'workflow_missing', status: 500 });
    return wf;
}

/**
 * One frame.
 * @param {object} unit       image unit (or the page object of a page entry)
 * @param {object} sceneData  entry of gen-targets.genEntries
 * @param {object} loadedBook
 * @param {object} o
 * @param {'quality'|'draft'} o.mode
 * @param {(heroId:string, lookId:string, variant:'full'|'waist') => object} o.refOf
 * @param {(heroId:string) => number} [o.framesOf]  frames of a hero in the book (for 3+ heroes)
 * @param {(heroId:string, lookId:string, reason:string) => string|null} [o.asText]  (Р4 изменено 18.12.2026)
 *   a hero whose reference cannot be had (series failed, limit spent, broken, clothes_empty): the
 *   reason → the hero is drawn by its text like an episodic one (text_heroes), the frame is NOT held
 * @returns {{workflow:object, workflow_name:string, prompt:string, negative:string, inputs:object[],
 *            refs:object[], refs_truncated:string[], needs:object[], only_heroes:boolean, look_patch:string[]}}
 *   needs — (hero, look) pairs of the frame without a usable reference: the frame cannot be drawn
 *   text_heroes — [{hero, look, reason}] drawn by their text (asText)
 */
function buildReferenceFrame(unit, sceneData, loadedBook, { mode, refOf, framesOf = () => 0, asText = null }) {
    const workflowName = WORKFLOW_OF_MODE[mode];
    if (!workflowName) throw new Error(`image_reference_mode ${JSON.stringify(mode)}`);
    const workflow = loadEditWorkflow(workflowName);
    const profile = provider.profileNameFromConnector(provider.getConnector(workflowName), 'image');
    const scene = sceneData.payload;
    const customNegative = String(promptBuilder.resolveNegativePrompt(unit, scene) || '').trim();

    const out = { workflow, workflow_name: workflowName, profile, inputs: [], refs: [], refs_truncated: [], needs: [], text_heroes: [], only_heroes: false, look_patch: [] };
    if (genTargets.isPageEntry(sceneData)) {
        out.prompt = promptBuilder.buildPagePrompt(unit);
        // §6.5: the background of an overlay page — no letters (the profile's pages.background_negative)
        out.negative = unit && unit.text_mode !== 'model'
            ? [customNegative, pageTextMode.backgroundNegative(profile)].filter(Boolean).join(', ')
            : customNegative;
    } else {
        const cls = shotClass(unit && unit.image && unit.image.shot);
        const passport = new Set(passportHeroes(loadedBook).map((h) => h.id));
        const participants = [...new Set(promptBuilder.resolveFrameParticipants(scene, unit))];
        const people = participants.filter((id) => passport.has(id));
        const looks = new Map(people.map((id) => [id, resolveHeroLook(loadedBook, sceneData.chapter, scene, id)]));
        // an empty appearance → an episodic hero (§3.4): text only, no reference
        const able = people.filter((id) => looks.get(id) && promptBuilder.buildCharacterPassport(looks.get(id)).appearance);
        let chosen = able;
        if (able.length > MAX_REFS) {
            const order = able.map((id, i) => ({ id, i, n: framesOf(id) })).sort((a, b) => b.n - a.n || a.i - b.i).slice(0, MAX_REFS);
            const keep = new Set(order.map((x) => x.id));
            chosen = able.filter((id) => keep.has(id));
            out.refs_truncated = able.filter((id) => !keep.has(id));
        }
        const variant = cls === 'full' ? 'full' : 'waist';
        for (const id of chosen) {
            const look = looks.get(id);
            if ((look.patched || []).length) out.look_patch.push(id);
            const r = refOf(id, look.look_id, variant);
            if (!r || r.reason) {
                const why = (r && r.reason) || 'missing';
                const text = asText ? asText(id, look.look_id, why) : null;
                if (text) out.text_heroes.push({ hero: id, look: look.look_id, reason: text });
                else out.needs.push({ hero: id, look: look.look_id, reason: why });
                continue;
            }
            out.refs.push({ hero: id, look: look.look_id, variant, sha256: r.sha256 });
            out.inputs.push({ name: inputName(r.sha256), path: r.path, sha256: r.sha256, bytes: r.bytes });
        }
        const byText = new Set(out.text_heroes.map((x) => x.hero));
        chosen = chosen.filter((id) => !byText.has(id));
        const withRef = new Set(chosen);
        // a hero with a reference: clothes (the shoes only in a full-length frame) and the emotion, no
        // appearance — the face comes from the picture; a hero without one: the whole passport line
        const heroLine = (id, parts) => {
            if (!withRef.has(id)) return null;
            const clothes = cls === 'full' ? parts.clothing.replace(/[\s.;:!?]+$/, '') : withoutFootwear(parts.clothing);
            const tail = [clothes, parts.state].filter(Boolean).join(', ');
            return tail ? `${id}: ${tail}` : id;
        };
        const sections = promptBuilder.buildImagePrompt(unit, scene, sceneData.chapter, loadedBook, { profile, heroLine });
        const plan = planLines(cls, people);
        const dot = (s) => (/[.!?…]["»”]?$/.test(s) ? s : `${s}.`);
        out.prompt = [plan.start, ...chosen.map((id, i) => roleLine(i + 1, id)), dot(`Scene: ${sections}`), plan.end].filter(Boolean).join(' ');

        const state = unit && unit.state;
        const named = state && typeof state === 'object' && !Array.isArray(state) && Object.keys(state).some(Boolean);
        out.only_heroes = !!named && chosen.length > 0 && chosen.length === participants.length
            && !namesOtherPeople(promptBuilder.frameText(unit, scene, sceneData.chapter, loadedBook), loadedBook, participants);
        const crowd = assemblyProfile.resolveAssembly('image', profile).defaults.negativeBase || DEFAULT_CROWD_NEGATIVE;
        out.negative = [customNegative, out.only_heroes ? crowd : ''].filter(Boolean).join(', ');
    }
    provider.applyValue(workflow, workflowName, 'positivePrompt', out.prompt);
    provider.applyValue(workflow, workflowName, 'negativePrompt', out.negative);   // may be '' — written as is (Р24)
    provider.applyValue(workflow, workflowName, 'seed', 0);                        // part_hash is over seed 0 (§4.3)
    applyReferences(workflow, workflowName, out.inputs.map((f) => f.name));
    return out;
}

/** The workflow snapshot of a built frame with its seed. */
function withSeed(workflow, workflowName, seed) {
    provider.applyValue(workflow, workflowName, 'seed', seed);
    return workflow;
}

module.exports = {
    buildReferenceFrame, withSeed, frameSeed, frameCounts, shotClass, planLines, withoutFootwear, namesOtherPeople,
    applyReferences, loadEditWorkflow, inputName, WORKFLOW_OF_MODE, FRAME_MODEL, MAX_REFS,
};
