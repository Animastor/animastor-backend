'use strict';

// IMAGE_REFERENCES stage 0 (animastor-docs architecture/IMAGE_REFERENCES.md §8, §9):
// install manifest image/qwen-image-edit — Qwen-Image-Edit-2511 + Lightning LoRA + mmproj,
// shared encoder/VAE with image/qwen-image, custom node animastor-image-ref (VLM judge).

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
            expect(d.source.download_url).to.equal(`https://huggingface.co/${repo}/resolve/main/${file}`);
        }
    });

    it('mmproj sits in the encoder folder (ComfyUI-GGUF finds it by the encoder base name)', () => {
        const te = dep(EDIT, 'model:image.clip.qwen2.5-vl-7b-instruct-q8-0');
        const mm = dep(EDIT, 'model:image.clip.mmproj-qwen2.5-vl-7b-instruct-f16');
        expect(mm.target_dir).to.equal(te.target_dir);
        const base = te.filename.replace(/\.gguf$/i, '').replace(/[-_.](q\d[a-z0-9_]*|f16|bf16|f32)$/i, '').toLowerCase();
        expect(mm.filename.toLowerCase()).to.include('mmproj').and.to.include(base);
    });

    it('shares the text encoder and VAE with image/qwen-image byte for byte (one copy on the node)', () => {
        for (const id of ['model:image.clip.qwen2.5-vl-7b-instruct-q8-0', 'model:image.vae.qwen-image-vae']) {
            const a = dep(EDIT, id);
            const b = dep(BASE, id);
            expect([a.filename, a.target_dir, a.size_bytes_approx, a.checksum.value])
                .to.deep.equal([b.filename, b.target_dir, b.size_bytes_approx, b.checksum.value]);
        }
        expect(dep(EDIT, 'custom-node:comfyui-gguf').install.source.commit)
            .to.equal(dep(BASE, 'custom-node:comfyui-gguf').install.source.commit);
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
    });

    it('disk budget = the model bytes; new bytes on a qwen-image node = UNet + LoRA + mmproj', () => {
        const models = EDIT.dependencies.filter((d) => d.kind === 'model');
        expect(EDIT.disk_budget.models_bytes_approx).to.equal(models.reduce((s, d) => s + d.size_bytes_approx, 0));
        expect(EDIT.disk_budget.note).to.include(String(12842830432 + 849608296 + 1354162912));
    });
});
