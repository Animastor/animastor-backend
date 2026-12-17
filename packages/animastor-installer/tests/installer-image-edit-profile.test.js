'use strict';

// IMAGE_REFERENCES stage 0 (animastor-docs architecture/IMAGE_REFERENCES.md §8, §9):
// install manifest image/qwen-image-edit — Qwen-Image-Edit-2511 + Lightning LoRA + mmproj for frames,
// Qwen-Image 2512 for hero portraits (Р16), shared UNet 2512 / encoder / VAE with image/qwen-image,
// custom node animastor-image-ref (portrait check by code: YuNet face share, Р4 / Р17).

const { expect } = require('chai');
const manifest = require('../src/installer/install-manifest');
const setupContract = require('../src/installer/setup-contract');

const EDIT = manifest.loadManifest('image/qwen-image-edit');
const BASE = manifest.loadManifest('image/qwen-image');
const dep = (m, id) => m.dependencies.find((d) => d.id === id);

describe('install manifest image/qwen-image-edit (IMAGE_REFERENCES stage 0)', () => {
    it('is valid, internal and hidden from the setup UI', () => {
        expect(EDIT._validation.errors).to.deep.equal([]);
        expect(EDIT.status).to.equal('internal');
        expect(EDIT.profile).to.deep.equal({ id: 'image/qwen-image-edit', type: 'image', name: 'qwen-image-edit' });
        const ids = setupContract.listSetupProfiles({ type: 'image' }).map((p) => p.id);
        expect(ids).to.not.include('image/qwen-image-edit');
    });

    it('pins the Edit files measured in spike 2 (sha256 + exact bytes, HF sources)', () => {
        const want = {
            'model:image.unet.qwen-image-edit-2511-q4-k-m': ['qwen-image-edit-2511-Q4_K_M.gguf', 'models/unet', 12842830432, '07951f61941a81e236cbd4a9b6f250d49626b3ba518f260135bf2e01a87cf1c8', 'unsloth/Qwen-Image-Edit-2511-GGUF'],
            'model:image.loras.qwen-image-edit-2511-lightning-4steps': ['Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors', 'models/loras', 849608296, '22226e8d05d354bb356627d428809f5afd7819399b077238a2b70a82883a904f', 'lightx2v/Qwen-Image-Edit-2511-Lightning'],
            'model:image.clip.mmproj-qwen2.5-vl-7b-instruct-f16': ['mmproj-Qwen2.5-VL-7B-Instruct-f16.gguf', 'models/clip', 1354162912, 'c24a7f5fcfc68286f0a217023b6738e73bea4f11787a43e8238d4bb1b8604cde', 'ggml-org/Qwen2.5-VL-7B-Instruct-GGUF'],
        };
        for (const [id, [file, dir, bytes, sha, repo]] of Object.entries(want)) {
            const d = dep(EDIT, id);
            expect(d, id).to.be.an('object');
            expect([d.filename, d.target_dir, d.size_bytes_approx, d.checksum.value, d.source.repository])
                .to.deep.equal([file, dir, bytes, sha, repo]);
            expect(d.requirement).to.equal('required');
            expect(d.source.revision).to.match(/^[0-9a-f]{40}$/);
            expect(d.source.download_url).to.equal(`https://huggingface.co/${repo}/resolve/${d.source.revision}/${file}`);
        }
    });

    // 17.12.2026: unsloth replaced qwen-image-2512-Q4_K_M.gguf on main — revision 'main' + a pinned sha256 = a failed clean install
    it('every model of both image profiles is downloaded from a pinned HF commit, never from a moving branch', () => {
        for (const m of [BASE, EDIT]) {
            for (const d of m.dependencies.filter((x) => x.kind === 'model')) {
                expect(d.source.revision, `${m.profile.id} ${d.filename}`).to.match(/^[0-9a-f]{40}$/);
                expect(d.source.download_url, d.filename)
                    .to.equal(`https://huggingface.co/${d.source.repository}/resolve/${d.source.revision}/${d.source.file_path}`);
            }
        }
        const unet = dep(BASE, 'model:image.unet.qwen-image-2512-q4-k-m');
        expect([unet.source.revision, unet.size_bytes_approx, unet.checksum.value]).to.deep.equal(
            ['1626d7531f84b4d2ea1cd6d2e69f41ec027dd354', 13244758560, 'b2a5f6249eb58ee10c9e2ce8cb1114b89897db23de2fdf7dc49140800aa928fc']);
    });

    it('mmproj sits in the encoder folder (ComfyUI-GGUF finds it by the encoder base name)', () => {
        const te = dep(EDIT, 'model:image.clip.qwen2.5-vl-7b-instruct-q8-0');
        const mm = dep(EDIT, 'model:image.clip.mmproj-qwen2.5-vl-7b-instruct-f16');
        expect(mm.target_dir).to.equal(te.target_dir);
        const base = te.filename.replace(/\.gguf$/i, '').replace(/[-_.](q\d[a-z0-9_]*|f16|bf16|f32)$/i, '').toLowerCase();
        expect(mm.filename.toLowerCase()).to.include('mmproj').and.to.include(base);
    });

    it('shares UNet 2512 (portraits, Р16), text encoder, VAE and (r3) the Turbo LoRA with image/qwen-image byte for byte', () => {
        expect(EDIT.provenance.builds_on_profile).to.equal('image/qwen-image');
        for (const id of ['model:image.unet.qwen-image-2512-q4-k-m', 'model:image.clip.qwen2.5-vl-7b-instruct-q8-0', 'model:image.vae.qwen-image-vae', 'model:image.loras.wuli-qwen-image-2512-turbo-4steps']) {
            const a = dep(EDIT, id);
            const b = dep(BASE, id);
            expect(a, id).to.be.an('object');
            expect([a.filename, a.target_dir, a.size_bytes_approx, a.checksum.value, a.source.download_url])
                .to.deep.equal([b.filename, b.target_dir, b.size_bytes_approx, b.checksum.value, b.source.download_url]);
        }
        expect(dep(EDIT, 'model:image.unet.qwen-image-2512-q4-k-m').provenance.workflows).to.deep.equal(['img-qwen-image-portrait']);
        // IMAGE_REFERENCES stage 1: the portrait workflow is img-qwen-image + the reference node, Turbo LoRA 0.6
        expect(dep(EDIT, 'model:image.loras.wuli-qwen-image-2512-turbo-4steps').provenance.workflows).to.deep.equal(['img-qwen-image-portrait']);
        expect(dep(EDIT, 'model:image.unet.qwen-image-edit-2511-q4-k-m').provenance.workflows).to.not.include('img-qwen-image-portrait');
        expect(EDIT.revision).to.equal('2026.12.17-r7');
        expect(dep(EDIT, 'custom-node:comfyui-gguf').install.source.commit)
            .to.equal(dep(BASE, 'custom-node:comfyui-gguf').install.source.commit);
    });

    it('text encoder = Mungert q8_0 rev 836d917 (the file measured on the image node), in both profiles', () => {
        for (const m of [EDIT, BASE]) {
            const te = dep(m, 'model:image.clip.qwen2.5-vl-7b-instruct-q8-0');
            expect([te.filename, te.size_bytes_approx, te.checksum.value]).to.deep.equal(
                ['Qwen2.5-VL-7B-Instruct-Q8_0.gguf', 8098525088, '0e7c41bee6d552ef890b23c68ea93b560e04ed294ab48e7e9144b12d2d4eafd5']);
            expect([te.source.repository, te.source.file_path, te.source.revision]).to.deep.equal(
                ['Mungert/Qwen2.5-VL-7B-Instruct-GGUF', 'Qwen2.5-VL-7B-Instruct-q8_0.gguf', '836d9172b4eb85fd1ce6fc433fd6a8cd63c5dcc1']);
            expect(te.source.download_url).to.equal(
                'https://huggingface.co/Mungert/Qwen2.5-VL-7B-Instruct-GGUF/resolve/836d9172b4eb85fd1ce6fc433fd6a8cd63c5dcc1/Qwen2.5-VL-7B-Instruct-q8_0.gguf');
        }
    });

    it('YuNet face model: pinned HF revision, sha256, MIT, models/facedetection', () => {
        const y = dep(EDIT, 'model:image.facedetection.yunet-2023mar');
        expect([y.filename, y.target_dir, y.size_bytes_approx, y.checksum.value, y.requirement]).to.deep.equal(
            ['face_detection_yunet_2023mar.onnx', 'models/facedetection', 232589, '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4', 'required']);
        expect(y.source.repository).to.equal('opencv/face_detection_yunet');
        expect(y.source.revision).to.match(/^[0-9a-f]{40}$/);
        expect(y.source.download_url).to.equal(`https://huggingface.co/opencv/face_detection_yunet/resolve/${y.source.revision}/face_detection_yunet_2023mar.onnx`);
        expect(y.license.spdx).to.equal('MIT');
    });

    it('SFace model (look reference A, r7): pinned HF revision, sha256, Apache-2.0, next to YuNet', () => {
        const f = dep(EDIT, 'model:image.facedetection.sface-2021dec');
        expect([f.filename, f.target_dir, f.size_bytes_approx, f.checksum.value, f.requirement]).to.deep.equal(
            ['face_recognition_sface_2021dec.onnx', 'models/facedetection', 38696353, '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79', 'required']);
        expect(f.source.download_url).to.equal(`https://huggingface.co/opencv/face_recognition_sface/resolve/${f.source.revision}/face_recognition_sface_2021dec.onnx`);
        expect(f.license.spdx).to.equal('Apache-2.0');
        expect(f.provenance.workflows).to.deep.equal(['img-qwen-edit-outfit']);
    });

    it('pins animastor-image-ref to a full worker commit + subdirectory, like animastor-voice-ref', () => {
        const n = dep(EDIT, 'custom-node:animastor-image-ref');
        expect(n.kind).to.equal('custom_node');
        expect(n.requirement).to.equal('required');
        expect(n.install.directory).to.equal('animastor-image-ref');
        expect(n.install.source.repository).to.equal('https://github.com/Animastor/animastor-worker');
        expect(n.install.source.commit).to.match(/^[0-9a-f]{40}$/);
        expect(n.install.source.subdirectory).to.equal('comfyui-nodes/animastor-image-ref');
        expect(n.provides_classes).to.deep.equal(['SaveImageAnimastorReference']);
        expect(n.provides_classes[0].startsWith('SaveImage'), 'worker findOutputNodes takes SaveImage*').to.equal(true);
        // no VLM judge on stage 1 (Р4): OpenCV only, no llama-cpp-python / transformers
        expect(n.python_requirements).to.deep.equal(['opencv-python-headless==4.11.0.86']);
        expect(JSON.stringify(EDIT)).to.not.match(/llama-cpp-python|transformers==|judge \(llama_cpp\)/);
    });

    it('disk budget = the model bytes; new bytes on a qwen-image node = Edit UNet + LoRA + mmproj + YuNet + SFace', () => {
        const models = EDIT.dependencies.filter((d) => d.kind === 'model');
        expect(EDIT.disk_budget.models_bytes_approx).to.equal(models.reduce((s, d) => s + d.size_bytes_approx, 0));
        expect(EDIT.disk_budget.note).to.include(String(12842830432 + 849608296 + 1354162912 + 232589 + 38696353));
        const base = BASE.dependencies.filter((d) => d.kind === 'model');
        expect(BASE.disk_budget.models_bytes_approx).to.equal(base.reduce((s, d) => s + d.size_bytes_approx, 0));
    });
});
