// The image models ezAI knows how to run: which files each needs, and which variants on Hugging Face fit in their place.

/** The parts of a model, named as the engine's recipes name them. */
export type ImageSlot = 'diffusion_model' | 'llm' | 'vae';
/** The folder of the engine's model directory each part is looked up in. */
export const SLOT_FOLDER: Record<ImageSlot, string> = { diffusion_model: 'diffusion_models', llm: 'text_encoders', vae: 'vae' };

export interface ImageFile {
  slot: ImageSlot;
  repo: string;
  /** The commit, so the file behind the name cannot change. */
  rev: string;
  file: string;
  size: number;
  sha256: string;
}
export interface ImageFamily {
  id: string;
  name: string;
  /** The engine's recipe: which parts go where, steps and guidance. */
  recipe: string;
  /** The original repository; variants name it as their base model. */
  base: string;
  license: string;
  licenseUrl: string;
  edits: boolean;
  files: ImageFile[];
}
/** A variant the user added: its own main file with the other parts of the family. */
export interface OwnImageModel {
  id: string;
  family: string;
  license: string;
  main: ImageFile;
}

const QWEN3: ImageFile = {
  slot: 'llm',
  repo: 'unsloth/Qwen3-4B-GGUF',
  rev: '22c9fc8a8c7700b76a1789366280a6a5a1ad1120',
  file: 'Qwen3-4B-Q4_K_M.gguf',
  size: 2_497_281_312,
  sha256: 'f6f851777709861056efcdad3af01da38b31223a3ba26e61a4f8bf3a2195813a',
};
const FLUX2_VAE: ImageFile = {
  slot: 'vae',
  repo: 'Comfy-Org/flux2-klein-4B',
  rev: '5b3abca5c0dc1ecd4eaf3340868d09063fc1c965',
  file: 'split_files/vae/flux2-vae.safetensors',
  size: 336_211_292,
  sha256: '868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3',
};

/** The first one is what a new user gets offered. */
export const IMAGE_FAMILIES: readonly ImageFamily[] = [
  {
    id: 'flux2-klein-4b',
    name: 'FLUX.2 klein 4B',
    recipe: 'flux2-klein-4b',
    base: 'black-forest-labs/FLUX.2-klein-4B',
    license: 'apache-2.0',
    licenseUrl: 'https://huggingface.co/black-forest-labs/FLUX.2-klein-4B',
    edits: true,
    files: [
      {
        slot: 'diffusion_model',
        repo: 'unsloth/FLUX.2-klein-4B-GGUF',
        rev: 'a09d5bb51ac4000ccd9643d10e9db3ed14200508',
        file: 'flux-2-klein-4b-Q4_K_M.gguf',
        size: 2_604_311_104,
        sha256: '0b25d143c8469b342bc5af3bce92b783bf6b0636d285f7b2f75e38af63af9a15',
      },
      QWEN3,
      FLUX2_VAE,
    ],
  },
  {
    id: 'flux3-klein',
    name: 'FLUX.3 Image klein',
    recipe: 'flux3-klein',
    base: 'black-forest-labs/flux-3-image-klein',
    license: 'flux-kommunity-license',
    licenseUrl: 'https://huggingface.co/unsloth/flux-3-image-klein-GGUF/blob/main/LICENSE.md',
    edits: true,
    files: [
      {
        slot: 'diffusion_model',
        repo: 'unsloth/flux-3-image-klein-GGUF',
        rev: '12ef13ce920d53f45fe805093910c899668b9e76',
        file: 'flux-3-image-klein-Q4_K_M.gguf',
        size: 3_666_908_064,
        sha256: 'a0fe17e27da7660832a3ae3fe35b9c5cd0d81566a4ea5ec7bb4a26421d4f8542',
      },
      {
        slot: 'llm',
        repo: 'unsloth/Qwen3-VL-4B-Instruct-GGUF',
        rev: '00c00da0690c4b14b5539b02c4ea5d7c9102b35e',
        file: 'Qwen3-VL-4B-Instruct-Q4_K_M.gguf',
        size: 2_497_282_336,
        sha256: 'd4dcd426bfba75752a312b266b80fec8136fbaca13c62d93b7ac41fa67f0492b',
      },
      FLUX2_VAE,
    ],
  },
  {
    id: 'z-image-turbo',
    name: 'Z-Image Turbo',
    recipe: 'z-image-turbo',
    base: 'Tongyi-MAI/Z-Image-Turbo',
    license: 'apache-2.0',
    licenseUrl: 'https://huggingface.co/Tongyi-MAI/Z-Image-Turbo',
    edits: false,
    files: [
      {
        slot: 'diffusion_model',
        repo: 'leejet/Z-Image-Turbo-GGUF',
        rev: 'c61c0e422dc8b541b7548cf33a4ef8302b0f8085',
        file: 'z_image_turbo-Q4_K.gguf',
        size: 3_864_250_304,
        sha256: '14b375ab4f226bc5378f68f37e899ef3c2242b8541e61e2bc1aff40976086fbd',
      },
      QWEN3,
      {
        slot: 'vae',
        repo: 'Comfy-Org/z_image_turbo',
        rev: '6fc90a3b1b653e935a0d175e260736de25b84df5',
        file: 'split_files/vae/ae.safetensors',
        size: 335_304_388,
        sha256: 'afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38',
      },
    ],
  },
];

/** Its place under the model directory; the hash in the name lets models share a part and keeps two `ae.safetensors` apart. */
export const fileId = (f: ImageFile): string => `${SLOT_FOLDER[f.slot]}/${f.sha256.slice(0, 12)}-${f.file.split('/').at(-1)}`;
export const fileUrl = (hub: string, f: ImageFile): string =>
  `${hub}/${f.repo}/resolve/${f.rev}/${f.file.split('/').map(encodeURIComponent).join('/')}`;
