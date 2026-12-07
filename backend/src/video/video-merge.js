const config = require('../config/runtime-config');
const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const videoTimeline = require('./video-timeline');
const { resolveAssembly } = require('@animastor/generation').promptProfiles.assemblyProfile;
// S-4: filename grammar composed from the canonical owner (bytes unchanged)
const artifactNaming = require('@animastor/generation').artifactNaming;
const profileOverride = require('../services/profile-override');

// Alignment constants — MUST mirror video-workflows.js (calculateFrames):
const ALIGN_FPS = parseInt(process.env.VIDEO_FPS || '24', 10);
const ALIGN_MIN_IU_DURATION = 1.0;
const MIN_VIDEO_BYTES = 10240;

function getOutputPath(...parts) {
    return path.join(config.OUTPUT_DIR, ...parts.filter(Boolean));
}

/** Resolve the active video profile's model-specific metadata from
 *  ai/profiles/video/{profileName}.json (via assembly-profile resolver).
 *  Returns { frameAlignment, requiresTrim, requiresKeyframeForcing } or null
 *  when no profile is configured or the profile has no video section.
 *
 *  Profile resolution priority mirrors video-workflows.js:
 *  user override → connector's profile.videoProfile → null (no profile).
 *  Uses profileOverride's connectorProfileName() which reads the connector's
 *  default via the workflow loader (safe — already loaded at startup). */
function resolveVideoProfileMeta() {
    try {
        const profileName = profileOverride.getOverride('video')
            || profileOverride.connectorProfileName('video')
            || null;
        if (!profileName) return null;
        const assembly = resolveAssembly('video', profileName);
        return assembly?.video || null;
    } catch {
        return null;
    }
}

const logPrefix = '[VIDEO-MERGE]';

function log(msg) {
    console.log(`${logPrefix} ${msg}`);
}

function warn(msg) {
    console.warn(`${logPrefix} ⚠️ ${msg}`);
}

function error(msg) {
    console.error(`${logPrefix} ❌ ${msg}`);
}

async function runFFmpeg(args) {
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        proc.stderr.on('data', d => { stderr += d.toString(); });
        proc.stdout.on('data', () => {});
        proc.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-500)}`));
        });
        proc.on('error', reject);
    });
}

function createConcatFile(filePaths) {
    const content = filePaths.map(f => `file '${f}'`).join('\n');
    const concatPath = path.join('/tmp', `vconcat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`);
    fs.writeFileSync(concatPath, content);
    return concatPath;
}

/** Remux a file to MP4 with the moov atom at the front (`+faststart`, -c copy:
 *  no re-encode, just metadata relocation). Without faststart the moov sits at
 *  the END of the file and players must download the whole file before they can
 *  start playback or seek — no progressive delivery (see
 *  docs/05-frontend/VIDEO_LOADING_RESEARCH.md). */
async function faststartRemux(inputPath, outputPath) {
    await runFFmpeg([
        '-y', '-i', inputPath,
        '-c', 'copy',
        '-movflags', '+faststart',
        outputPath, '-loglevel', 'error',
    ]);
    return outputPath;
}

async function concatVideos(inputPaths, outputPath) {
    if (inputPaths.length === 0) return null;
    if (inputPaths.length === 1) {
        fs.copyFileSync(inputPaths[0], outputPath);
        return outputPath;
    }

    const concatFile = createConcatFile(inputPaths);
    try {
        // +faststart: moov atom at the FRONT of the file. Without it the moov
        // lands at the end and a player must download the whole file before it
        // can start or seek (no progressive playback, slow first frame — see
        // docs/05-frontend/VIDEO_LOADING_RESEARCH.md). -c copy: no re-encode.
        await runFFmpeg(['-f', 'concat', '-safe', '0', '-i', concatFile, '-c', 'copy', '-movflags', '+faststart', outputPath, '-y']);
        log(`Merged ${inputPaths.length} videos → ${path.basename(outputPath)}`);
        return outputPath;
    } finally {
        try { fs.unlinkSync(concatFile); } catch {}
    }
}

/** Load the scene's units (order + audio durations) from image_units so the
 *  merge can align the video timeline to the audio/start_ms timeline. */
async function loadSceneUnitDurations(buildId, bookId, chapterId, sceneId) {
    try {
        const iuRepo = require('../storage/postgres/repositories/iu-repo');
        const rows = await iuRepo.getImageUnitsForScene(buildId, bookId, chapterId, sceneId);
        if (!rows || rows.length === 0) return null;
        const sorted = [...rows].sort((a, b) => (a.scene_order || 0) - (b.scene_order || 0));
        return sorted.map(r => {
            const est = r.estimated_duration_sec && r.estimated_duration_sec > 0 ? r.estimated_duration_sec : null;
            const real = r.start_ms != null && r.end_ms != null ? (r.end_ms - r.start_ms) / 1000 : null;
            return est || real || ALIGN_MIN_IU_DURATION;
        });
    } catch (err) {
        warn(`loadSceneUnitDurations failed for ${bookId}/${chapterId}/${sceneId}: ${err.message}`);
        return null;
    }
}

/** Trim a video to exactly `targetFrames` frames with `-c copy` (frame-exact,
 *  no re-encode) + faststart (moov at front — a trimmed clip can be concat'd
 *  or streamed directly without a full download). Returns the trimmed path, or
 *  the original when no trim is needed (target missing / target >= actual). */
async function trimVideoToFrames(filePath, targetFrames) {
    if (!targetFrames || targetFrames <= 0) return filePath;
    const actual = await countVideoFrames(filePath);
    if (actual == null || targetFrames >= actual) return filePath;
    const trimmed = filePath + '.trim.mp4';
    try {
        await runFFmpeg(['-y', '-i', filePath, '-c', 'copy', '-frames:v', String(targetFrames), '-movflags', '+faststart', trimmed, '-loglevel', 'error']);
        if (fs.existsSync(trimmed) && fs.statSync(trimmed).size >= MIN_VIDEO_BYTES) return trimmed;
        try { fs.unlinkSync(trimmed); } catch {}
        return filePath;
    } catch (err) {
        warn(`trimVideoToFrames failed for ${path.basename(filePath)}: ${err.message}`);
        try { fs.unlinkSync(trimmed); } catch {}
        return filePath;
    }
}function countVideoFrames(filePath) {
    return new Promise(resolve => {
        const proc = spawn('ffprobe', [
            '-v', 'error', '-count_frames', '-select_streams', 'v:0',
            '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', filePath,
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        proc.stdout.on('data', d => { out += d.toString(); });
        proc.on('error', () => resolve(null));
        proc.on('close', () => {
            const v = parseInt(out.trim(), 10);
            resolve(Number.isFinite(v) && v > 0 ? v : null);
        });
    });

}

/** Probe every video frame's PTS (seconds, in display order). */
function probeFramePtsSec(filePath) {
    return new Promise(resolve => {
        const proc = spawn('ffprobe', [
            '-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', filePath,
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        proc.stdout.on('data', d => { out += d.toString(); });
        proc.on('error', () => resolve(null));
        proc.on('close', () => {
            const pts = out.split(/\r?\n/).map(s => parseFloat(s.trim())).filter(Number.isFinite);
            resolve(pts.length > 0 ? pts : null);
        });
    });
}

/** Encode args for a bitrate-capped playback derivative (VBV: average =
 *  maxrate = bitrateKbps). 0/disabled → the near-lossless CRF 18 fallback. */
function profileVideoEncodeArgs(bitrateKbps) {
    if (bitrateKbps && bitrateKbps > 0) {
        return ['-c:v', 'libx264', '-preset', 'veryfast', '-b:v', `${bitrateKbps}k`, '-maxrate', `${bitrateKbps}k`, '-bufsize', `${bitrateKbps * 2}k`];
    }
    return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18'];
}

/** Core re-encode: bitrate-capped profile + faststart. When
 *  forceKeyFramesExpr is given (unit-boundary frame indices), those exact
 *  frames become IDR keyframes. Frame count is preserved (-fps_mode
 *  passthrough); audio (if any) is copied. */
async function encodeVideoProfile(inputPath, outputPath, bitrateKbps, forceKeyFramesExpr = null) {
    const args = [
        '-y', '-i', inputPath,
        ...profileVideoEncodeArgs(bitrateKbps),
    ];
    if (forceKeyFramesExpr) args.push('-force_key_frames', forceKeyFramesExpr);
    args.push('-fps_mode', 'passthrough', '-c:a', 'copy', '-movflags', '+faststart', outputPath, '-loglevel', 'error');
    await runFFmpeg(args);
    return outputPath;
}

/** PLAYER's lightweight playback derivative (PLAYBACK_VIDEO_BITRATE_KBPS,
 *  default 2000 kbps) — served to the Player, never exported from. */
async function encodePlaybackProfile(inputPath, outputPath, forceKeyFramesExpr = null) {
    return encodeVideoProfile(inputPath, outputPath, config.PLAYBACK_VIDEO_BITRATE_KBPS, forceKeyFramesExpr);
}

/** SOURCE/master profile (SOURCE_VIDEO_BITRATE_KBPS, default 3500 kbps): caps
 *  the pipeline's raw group clips ONCE at ingest (the ComfyUI SaveVideo node
 *  has no bitrate controls, so clips arrive at 4-6+ Mbps for 768p animation).
 *  Stored sources stay export-worthy (near-transparent at 3.5 Mbps) while
 *  storage and the merge's playback re-encode start from a sane bitrate. */
async function encodeSourceProfile(inputPath, outputPath) {
    return encodeVideoProfile(inputPath, outputPath, config.SOURCE_VIDEO_BITRATE_KBPS, null);
}

/** Average video bitrate of a file (kbps), or null when it can't be probed. */
function probeVideoBitrateKbps(filePath) {
    const r = spawnSync('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=bit_rate',
        '-of', 'default=noprint_wrappers=1:nokey=1', filePath,
    ], { encoding: 'utf8' });
    const v = parseFloat((r.stdout || '').trim());
    return Number.isFinite(v) && v > 0 ? v / 1000 : null;
}

/** Re-encode a video, forcing an IDR keyframe at the LAST frame at-or-before
 *  each unit boundary (cumulative unit durations in seconds). Returns true on
 *  success. Rationale: Android MediaPlayer.seekTo is keyframe-aligned — it
 *  decodes from the nearest keyframe AT-OR-BEFORE the target. The merged video
 *  is VFR with cumulative PTS drift (concat of trimmed clips), so time-based
 *  -force_key_frames lands one frame after the boundary and the seek skips to
 *  the previous unit's keyframe (the "one-unit shift": N-th unit → N-1-th
 *  unit content). Forcing the keyframe on the last frame at-or-before the
 *  boundary makes the seek land within one frame of the unit start (the frame
 *  right at the transition — imperceptible). Frame count is preserved
 *  (passthrough fps mode); only the stream is re-encoded (playback profile,
 *  see playbackVideoEncodeArgs). Audio (if any) is copied. durationsOverride
 *  (unit durations, seconds) bypasses the DB lookup — used by the batch
 *  re-encode tool for existing builds whose DB rows may be gone. */
async function forceKeyframesAtUnitBoundaries(videoPath, buildId, bookId, chapterId, sceneId, durationsOverride = null, bitrateKbps = null) {
    try {
        const durations = durationsOverride || await loadSceneUnitDurations(buildId, bookId, chapterId, sceneId);
        if (!durations || durations.length <= 1) return true; // single unit — keyframe at 0 exists

        const framePts = await probeFramePtsSec(videoPath);
        if (!framePts || framePts.length === 0) return false;

        // Unit boundary times (seconds) = cumulative durations (audio timeline,
        // which the merged video is aligned to by alignGroupClips).
        const boundaries = [];
        let acc = 0;
        for (let i = 0; i < durations.length - 1; i++) {
            acc += durations[i];
            boundaries.push(acc);
        }
        if (boundaries.length === 0) return true;

        // For each boundary, find the index of the LAST frame with PTS <= it
        // (frame indices are stable under re-encode: -fps_mode passthrough
        // preserves the frame count exactly).
        const indices = [];
        for (const b of boundaries) {
            let idx = -1;
            for (let i = 0; i < framePts.length; i++) {
                if (framePts[i] <= b + 1e-6) idx = i;
                else break;
            }
            if (idx > 0 && !indices.includes(idx)) indices.push(idx);
        }
        if (indices.length === 0) return true;

        const expr = 'expr:' + indices.map(i => `eq(n,${i})`).join('+');
        const tmp = videoPath + '.kf.mp4';
        // Encode with the specified bitrate (PLAYBACK for player, SOURCE for
        // export). null → playback profile (backward-compatible default);
        // an explicit 0 is honored as near-lossless CRF 18 (a deployment that
        // disables the SOURCE cap must not silently fall back to PLAYBACK).
        const kbps = (bitrateKbps == null) ? config.PLAYBACK_VIDEO_BITRATE_KBPS : bitrateKbps;
        await encodeVideoProfile(videoPath, tmp, kbps, expr);
        if (fs.existsSync(tmp) && fs.statSync(tmp).size >= MIN_VIDEO_BYTES) {
            fs.renameSync(tmp, videoPath);
            log(`Forced keyframes at frames [${indices.join(', ')}] (unit boundaries ${boundaries.map(b => b.toFixed(3)).join(', ')}s)`);
            return true;
        }
        try { fs.unlinkSync(tmp); } catch {}
        return false;
    } catch (err) {
        warn(`forceKeyframesAtUnitBoundaries failed: ${err.message}`);
        try { fs.unlinkSync(videoPath + '.kf.mp4'); } catch {}
        return false;
    }
}

/** Trim every group clip to its exact audio-duration frame count so the merged
 *  scene video's timeline equals the audio/start_ms timeline (removes the
 *  alignment tax per group, e.g. LTX 8n+1). Returns the trimmed file list
 *  (original files untouched). Degrades gracefully — on any failure returns
 *  originals.
 *
 *  Profile-driven: when profileMeta.requiresTrim is explicitly false, trimming
 *  is skipped (models that produce clips at exact frame counts have no tax).
 *  When profileMeta is null (no profile resolved), trimming proceeds as before
 *  (safe default: trimming exact-count clips is a no-op — computeGroupTargetFrames
 *  matches them at the raw sum, so trimVideoToFrames leaves them untouched). */
async function alignGroupClips(files, buildId, bookId, chapterId, sceneId, profileMeta = null) {
    // Profile-driven skip: models without the alignment tax have nothing to trim.
    if (profileMeta && profileMeta.requiresTrim === false) {
        log(`alignGroupClips: skip (profile ${profileMeta.frameAlignment}-aligned, no trim needed) for ${bookId}/${chapterId}/${sceneId}`);
        return files;
    }

    try {
        const durations = await loadSceneUnitDurations(buildId, bookId, chapterId, sceneId);
        if (!durations) return files;

        const rawFrames = durations.map(d => Math.max(
            Math.round(ALIGN_MIN_IU_DURATION * ALIGN_FPS), Math.round(d * ALIGN_FPS)
        ));

        const groupSec = [];
        for (const f of files) {
            const dur = await videoTimeline.probeVideoDurationSec(f);
            if (dur == null) return files;
            groupSec.push(dur);
        }
        const alignment = (profileMeta && profileMeta.frameAlignment > 0) ? profileMeta.frameAlignment : 8;
        const targets = videoTimeline.computeGroupTargetFrames(rawFrames, groupSec, ALIGN_FPS, alignment);
        if (targets.length !== files.length) return files;

        const trimmed = [];
        for (let i = 0; i < files.length; i++) {
            trimmed.push(await trimVideoToFrames(files[i], targets[i]));
        }
        log(`Aligned ${files.length} group clip(s) to the audio timeline for ${bookId}/${chapterId}/${sceneId}`);
        return trimmed;
    } catch (err) {
        warn(`alignGroupClips failed for ${bookId}/${chapterId}/${sceneId}: ${err.message} — merging untrimmed`);
        return files;
    }
}

// Собирает файлы видео-групп для указанной сцены в порядке генерации.
// Группы именуются `{prefix}_gN.mp4` (N>=1). Базовый `{prefix}.mp4` —
// результат склейки, в список групп не входит.
function findSceneVideoGroups(buildId, bookId, chapterId, sceneId, suffixes = null) {
    const dir = getOutputPath(buildId);
    if (!fs.existsSync(dir)) return [];
    const prefix = artifactNaming.scenePrefix(bookId, chapterId, sceneId);

    let files;
    if (Array.isArray(suffixes) && suffixes.length > 0) {
        // Явный порядок из video-orchestrator (источник истины — state machine,
        // не порядок readdir): группы, переданные в правильном порядке.
        files = suffixes.map(s => {
            const name = `${prefix}${s || ''}.mp4`;
            return fs.existsSync(path.join(dir, name)) ? path.join(dir, name) : null;
        }).filter(Boolean);
    } else {
        // Fallback: сканируем диск. Сортируем по номеру группы численно
        // (лексикографически _g10 < _g2), базовый файл исключаем. Промежуточные
        // temp-файлы ({prefix}.src.mp4 / *.kf.mp4 / *.merge.mp4 / *.single.mp4 /
        // *.cap.mp4 / *.trim.mp4) исключаются — при жёстком краше процесса они
        // остаются на диске и не должны читаться как группы.
        files = fs.readdirSync(dir)
            .filter(f => f.startsWith(prefix) && f.endsWith('.mp4') && f !== `${prefix}.mp4`
                && !f.endsWith('.mp4.mp4')
                && !/(?:\.(?:src|kf|merge|single|cap|trim))\.mp4$/.test(f))
            .sort((a, b) => {
                const na = parseInt((a.match(/_g(\d+)/) || [0, 0])[1], 10);
                const nb = parseInt((b.match(/_g(\d+)/) || [0, 0])[1], 10);
                return na - nb;
            })
            .map(f => path.join(dir, f));
    }

    return files;
}

// Склеивает видео-группы сцены в единый `{prefix}.mp4` для плеера.
// Групповые файлы `_gN.mp4` НЕ удаляются — они остаются отдельными
// чанками для точечной dirty-регенерации и экспорта.
// При одном файле — просто копирует его в финальный путь.
async function mergeSceneVideoGroups(redis, buildId, bookId, chapterId, sceneId, suffixes = null) {
    const lockKey = `animastor:video-merge-lock:${bookId}:${chapterId}:${sceneId}`;
    const lock = await redis.set(lockKey, buildId, 'NX', 'EX', 300);
    if (!lock) {
        log(`Merge already in progress: ${bookId}/${chapterId}/${sceneId}`);
        return null;
    }
    try {
        const files = findSceneVideoGroups(buildId, bookId, chapterId, sceneId, suffixes);
        log(`mergeSceneVideoGroups: scene=${bookId}/${chapterId}/${sceneId} suffixes=[${(suffixes || []).join(',')}] files=[${files.map(f => path.basename(f)).join(', ')}]`);
        if (files.length === 0) {
            log(`Nothing to merge for ${bookId}/${chapterId}/${sceneId} (no group files)`);
            return null;
        }

        const finalPath = path.join(getOutputPath(buildId), artifactNaming.sceneVideoName(bookId, chapterId, sceneId));

        if (files.length === 1) {
            // The Player streams this file: a plain copy would keep the group
            // clip's high pipeline bitrate (5+ Mbps — constant buffering on
            // mobile) AND its moov at the END (no progressive playback/seek).
            // Re-encode into the playback profile instead (bitrate cap +
            // faststart); fall back to a faststart remux on encode failure.
            const tempSingle = finalPath + '.single.mp4';
            try {
                await encodePlaybackProfile(files[0], tempSingle);
                fs.renameSync(tempSingle, finalPath);
                log(`Single group encoded to playback profile: ${bookId}/${chapterId}/${sceneId} → ${path.basename(finalPath)}`);
            } catch (err) {
                warn(`playback profile encode failed for ${path.basename(finalPath)}: ${err.message} — faststart remux instead`);
                try { fs.unlinkSync(tempSingle); } catch {}
                try {
                    await faststartRemux(files[0], tempSingle);
                    fs.renameSync(tempSingle, finalPath);
                } catch (err2) {
                    warn(`faststart remux failed for ${path.basename(finalPath)}: ${err2.message} — copying as-is`);
                    try { fs.unlinkSync(tempSingle); } catch {}
                    fs.copyFileSync(files[0], finalPath);
                }
            }
            return finalPath;
        }

        const tempPath = finalPath + '.merge.mp4';

        // Profile-driven alignment: resolve the active video profile's metadata
        // (e.g. LTX 8N+1 requires trim; non-LTX models don't).
        const videoMeta = resolveVideoProfileMeta();

        // Align each group clip to the audio timeline before concat so the
        // merged video's unit boundaries match start_ms (see video-timeline.js).
        const alignedFiles = await alignGroupClips(files, buildId, bookId, chapterId, sceneId, videoMeta);
        log(`Merging ${alignedFiles.length} video groups for ${bookId}/${chapterId}/${sceneId}`);
        const result = await concatVideos(alignedFiles, tempPath);
        if (!result) return null;

        // ROOT-CAUSE FIX (unit seek landing in the previous unit): Android
        // MediaPlayer.seekTo is KEYFRAME-ALIGNED — it decodes from the nearest
        // keyframe at-or-before the target. If no keyframe sits exactly on a
        // unit boundary, a seek to that unit's start_ms lands on the previous
        // unit's last keyframe and the player shows the PREVIOUS unit's frames
        // until playback catches up (the "one-unit shift", N-th unit → N-1-th
        // unit content). Force a keyframe at every unit boundary so seekTo()
        // lands exactly on the selected unit's first frame. Profile-driven:
        // skipped when the active profile explicitly disables it.
        let forced = true;
        if (videoMeta?.requiresKeyframeForcing !== false) {
            forced = await forceKeyframesAtUnitBoundaries(tempPath, buildId, bookId, chapterId, sceneId);
        }
        if (forced) {
            log(`Forced unit-boundary keyframes: ${bookId}/${chapterId}/${sceneId}`);
        } else {
            warn(`forceKeyframesAtUnitBoundaries failed for ${bookId}/${chapterId}/${sceneId} — seek may land one unit early`);
        }

        // Clean up trimmed intermediates (never touches the original _gN files).
        for (const f of alignedFiles) {
            if (f.endsWith('.trim.mp4')) {
                try { fs.unlinkSync(f); } catch {}
            }
        }

        fs.renameSync(tempPath, finalPath);

        // Групповые файлы сознательно сохраняются (чанки остаются отдельными).
        log(`Merge complete: ${bookId}/${chapterId}/${sceneId}`);
        return finalPath;
    } finally {
        await redis.del(lockKey);
    }
}

/** width / height / fps of the first video stream (the frame profile of the book export). */
function probeVideoFormat(filePath) {
    return new Promise(resolve => {
        const proc = spawn('ffprobe', [
            '-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'json', filePath,
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        proc.stdout.on('data', d => { out += d.toString(); });
        proc.on('error', () => resolve(null));
        proc.on('close', () => {
            try {
                const st = (JSON.parse(out).streams || [])[0];
                if (!st || !(st.width > 0) || !(st.height > 0)) return resolve(null);
                const [n, dd] = String(st.r_frame_rate || '').split('/').map(Number);
                const fps = n > 0 && dd > 0 ? n / dd : ALIGN_FPS;
                resolve({ width: st.width, height: st.height, fps, fpsExpr: n > 0 && dd > 0 ? `${n}/${dd}` : String(ALIGN_FPS) });
            } catch (_) { resolve(null); }
        });
    });
}

/**
 * A still clip of `seconds` in the export frame profile (VBook 5 §6.3): the
 * page picture letterboxed into the frame, or a black frame (picture = null).
 * Exactly round(seconds × fps) frames, SOURCE bitrate, no audio track.
 */
async function makeStillClip(picture, seconds, fmt, outPath) {
    const frames = Math.max(1, Math.round(seconds * fmt.fps));
    const size = `${fmt.width}x${fmt.height}`;
    const input = picture
        ? ['-loop', '1', '-framerate', fmt.fpsExpr, '-i', picture]
        : ['-f', 'lavfi', '-i', `color=c=black:s=${size}:r=${fmt.fpsExpr}`];
    const vf = picture
        ? `scale=${fmt.width}:${fmt.height}:force_original_aspect_ratio=decrease,pad=${fmt.width}:${fmt.height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p`
        : 'setsar=1,format=yuv420p';
    await runFFmpeg([
        '-y', ...input,
        '-vf', vf, '-r', fmt.fpsExpr, '-frames:v', String(frames),
        ...profileVideoEncodeArgs(config.SOURCE_VIDEO_BITRATE_KBPS),
        '-an', '-movflags', '+faststart', outPath, '-loglevel', 'error',
    ]);
    return outPath;
}

/** The video source of one scene: its group clips (_gN.mp4) or the playback file; null when none. */
function sceneVideoSource(buildId, bookId, chapterId, sceneId) {
    const groups = findSceneVideoGroups(buildId, bookId, chapterId, sceneId);
    if (groups.length) return { groups, playback: null, probe: groups[0] };
    const playback = getOutputPath(buildId, artifactNaming.sceneVideoName(bookId, chapterId, sceneId));
    if (fs.existsSync(playback)) return { groups: [], playback, probe: playback };
    return null;
}

/** Export build: merge the book video in PLAYBACK ORDER (VBook 5 §6.3,
 *  services/book-timeline) — the same layout as the merged mp3:
 *    page                      → its picture for D seconds (no picture → black frame);
 *    scene with video          → the SOURCE group clips (_gN.mp4), as before;
 *    scene with audio, no video→ black frame for D (logged);
 *    scene without audio       → skipped on both tracks.
 *  Scenes use the SOURCE group clips — NOT the playback-profile merged scene
 *  files, so the export keeps the pipeline's SOURCE/master quality
 *  (SOURCE_VIDEO_BITRATE_KBPS). Per scene the groups are aligned
 *  (profile-driven frameAlignment trim), concat'd, then re-encoded at SOURCE
 *  bitrate to force keyframes at unit boundaries (the re-encode also
 *  guarantees faststart in every scene segment). The still clips are encoded
 *  in the frame profile of the first scene video (size, fps). No scene video
 *  at all → null (nothing to export, as before). Used by the export route;
 *  the Player keeps using the lightweight scene merges. */
async function mergeBookVideosFromSources(redis, bookId, buildId, entries, opts = {}) {
    const lockKey = `animastor:video-book-merge-lock:${bookId}`;
    const lock = await redis.set(lockKey, buildId, 'NX', 'EX', 600);
    if (!lock) {
        log(`Book merge already in progress: ${bookId}`);
        return null;
    }
    try {
        const finalPath = getOutputPath(buildId, artifactNaming.bookVideoName(bookId));
        const tempPath = finalPath + '.book.mp4';
        const parts = [];
        const temps = [];
        // Profile-driven alignment for the export path: resolve once for the
        // whole book (all scenes use the same video model).
        const videoMeta = resolveVideoProfileMeta();
        try {
            const timeline = require('../services/book-timeline');
            const { items } = await timeline.buildBookTimeline({
                entries, buildId, bookId,
                readiness: opts.readiness,
                holdDefault: opts.holdDefault,
                warn,
            });
            const sources = new Map();
            let fmt = null;
            for (const it of items) {
                // step 4c: only a READY scene video (readiness) is a source; else black frame
                if (it.kind !== 'scene' || !it.video_ready) continue;
                const src = sceneVideoSource(buildId, bookId, it.chapter_id, it.scene_id);
                sources.set(it.scene_id + '\u0000' + it.chapter_id, src);
                if (src && !fmt) fmt = await probeVideoFormat(src.probe);
            }
            if (!fmt) {
                log(`No source videos to export for book ${bookId}`);
                return null;
            }
            const stillPath = (it, what) => getOutputPath(buildId, `${artifactNaming.scenePrefix(bookId, it.chapter_id, it.scene_id)}.${what}.export.mp4`);

            for (const it of items) {
                if (it.kind === 'page') {
                    const clip = stillPath(it, 'page');
                    await makeStillClip(it.image, it.duration, fmt, clip);
                    if (!it.image) log(`Export: page ${it.scene_id} has no picture — black frame ${it.duration.toFixed(3)} s`);
                    temps.push(clip);
                    parts.push(clip);
                    continue;
                }
                const src = sources.get(it.scene_id + '\u0000' + it.chapter_id);
                if (!src) {
                    const clip = stillPath(it, 'black');
                    await makeStillClip(null, it.duration, fmt, clip);
                    log(`Export: scene ${it.chapter_id}/${it.scene_id} has audio but no video — black frame ${it.duration.toFixed(3)} s`);
                    temps.push(clip);
                    parts.push(clip);
                    continue;
                }
                if (!src.groups.length) {
                    // Fallback: no source clips for this scene (prebuilt/demo
                    // books without _gN.mp4) — use the Player's merged scene
                    // file so the export doesn't 404. Quality is the playback
                    // profile, not master — better than no export at all.
                    log(`Export fallback: ${bookId}/${it.chapter_id}/${it.scene_id} has no sources — using playback file`);
                    parts.push(src.playback);
                    continue;
                }
                // Profile-driven alignment: trim group clips to exact audio frame counts
                // before concat (removes the alignment tax when the active
                // profile requires it). Single-group scenes flow through the
                // same path so the exported book timeline matches audio exactly.
                const aligned = await alignGroupClips(
                    src.groups, buildId, bookId, it.chapter_id, it.scene_id, videoMeta
                );
                const sceneTemp = getOutputPath(buildId, `${artifactNaming.sceneVideoName(bookId, it.chapter_id, it.scene_id)}.src.mp4`);
                const merged = await concatVideos(aligned, sceneTemp);
                if (!merged) continue;

                // Force keyframes at unit boundaries in the export scene video
                // (SOURCE bitrate — export quality, not playback).
                if (videoMeta?.requiresKeyframeForcing !== false) {
                    await forceKeyframesAtUnitBoundaries(
                        sceneTemp, buildId, bookId, it.chapter_id, it.scene_id,
                        null, config.SOURCE_VIDEO_BITRATE_KBPS
                    );
                }

                // Clean up trimmed intermediates.
                for (const f of aligned) {
                    if (f.endsWith('.trim.mp4')) {
                        try { fs.unlinkSync(f); } catch {}
                    }
                }

                temps.push(sceneTemp);
                parts.push(sceneTemp);
            }

            if (parts.length === 0) {
                log(`No source videos to export for book ${bookId}`);
                return null;
            }

            if (parts.length === 1) {
                fs.copyFileSync(parts[0], tempPath);
            } else {
                const result = await concatVideos(parts, tempPath);
                if (!result) return null;
            }
            fs.renameSync(tempPath, finalPath);
            log(`Book merge from SOURCES complete: ${bookId} → ${path.basename(finalPath)} (${items.length} elements, ${timeline.timelineSeconds(items).toFixed(3)} s planned)`);
            return finalPath;
        } finally {
            for (const t of temps) { try { fs.unlinkSync(t); } catch {} }
            try { fs.unlinkSync(tempPath); } catch {}
        }
    } finally {
        await redis.del(lockKey);
    }
}

async function mergeBookVideos(redis, bookId, buildId, scenes) {
    const lockKey = `animastor:video-book-merge-lock:${bookId}`;
    const lock = await redis.set(lockKey, buildId, 'NX', 'EX', 600);
    if (!lock) {
        log(`Book merge already in progress: ${bookId}`);
        return null;
    }
    try {
        const inputPaths = [];
        for (const scene of scenes) {
            const scenePath = getOutputPath(buildId, artifactNaming.sceneVideoName(bookId, scene.chapter_id, scene.scene_id));
            if (fs.existsSync(scenePath)) {
                inputPaths.push(scenePath);
            }
        }

        if (inputPaths.length <= 1) {
            log(`Nothing to merge for book ${bookId} (${inputPaths.length} scene(s))`);
            return null;
        }

        const finalPath = getOutputPath(buildId, artifactNaming.bookVideoName(bookId));
        const tempPath = finalPath + '.book.mp4';

        log(`Merging ${inputPaths.length} scene videos for book ${bookId}`);
        const result = await concatVideos(inputPaths, tempPath);
        if (!result) return null;

        fs.renameSync(tempPath, finalPath);
        log(`Book merge complete: ${bookId} → ${finalPath}`);
        return finalPath;
    } finally {
        await redis.del(lockKey);
    }
}

/**
 * Mux video and audio into a single MP4 file using ffmpeg.
 * If audio or video is missing, returns the existing track.
 */
async function muxVideoAudio(videoPath, audioPath, outputPath) {
    const hasVideo = videoPath && fs.existsSync(videoPath);
    const hasAudio = audioPath && fs.existsSync(audioPath);

    if (!hasVideo && !hasAudio) {
        error(`muxVideoAudio: neither video nor audio found`);
        return null;
    }

    if (!hasVideo) {
        log(`muxVideoAudio: no video, copying audio only`);
        fs.copyFileSync(audioPath, outputPath);
        return outputPath;
    }

    if (!hasAudio) {
        log(`muxVideoAudio: no audio, copying video only`);
        fs.copyFileSync(videoPath, outputPath);
        return outputPath;
    }

    await runFFmpeg([
        '-i', videoPath,
        '-i', audioPath,
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-shortest',
        // +faststart: the export file is played in browsers/players too.
        '-movflags', '+faststart',
        outputPath, '-y'
    ]);
    log(`Muxed video+audio → ${path.basename(outputPath)}`);
    return outputPath;
}

module.exports = {
    // orchestration v2 (video_merge, ADR §13 п.11) composes the scene merge from
    // these steps with its own durations — the legacy entry points are unchanged
    trimVideoToFrames,
    faststartRemux,
    resolveVideoProfileMeta,
    mergeSceneVideoGroups,
    mergeBookVideos,
    mergeBookVideosFromSources,
    makeStillClip,
    probeVideoFormat,
    concatVideos,
    muxVideoAudio,
    encodePlaybackProfile,
    encodeSourceProfile,
    probeVideoBitrateKbps,
    forceKeyframesAtUnitBoundaries,
};
