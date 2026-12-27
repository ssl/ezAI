// The picture tools Claude sees (mcp__images__*). Every call goes through `call`: the daemon owns the engine and the pictures.
import type { ToolResult } from './browser-tools.ts';

type Zod = typeof import('zod').z;

const SIDE = { min: 256, max: 1536 };
export const isImageTool = (name: string): boolean => name.startsWith('mcp__images__');

export function imageToolSpecs(z: Zod) {
  const side = z.number().int().min(SIDE.min).max(SIDE.max).optional();
  return {
    make: {
      description:
        "Make a picture from a description with the image model on the user's computer (free, takes from 20 seconds to a few minutes). Returns the picture and the file it is saved in; copy that file to where it is needed.",
      shape: {
        prompt: z.string().min(1).max(4000).describe('What the picture shows, in English, concrete: subject, setting, light, style'),
        width: side.describe('Pixels, default 1024'),
        height: side.describe('Pixels, default 1024'),
      },
    },
    edit: {
      description:
        'Change a picture with an instruction, on the same local model. Returns the new picture and the file it is saved in; the original stays as it is.',
      shape: {
        prompt: z.string().min(1).max(4000).describe('What to change and what to keep, in English'),
        path: z.string().max(4096).describe('A PNG, JPEG or WebP file in the working folder, or one these tools made'),
      },
    },
  };
}
export type ImageToolName = keyof ReturnType<typeof imageToolSpecs>;
export const IMAGE_TOOLS = ['make', 'edit'].map((n) => `mcp__images__${n}`);

/** When `call` rejects, Claude gets the error as the tool's result. */
export async function buildImageMcp(call: (name: string, args: unknown) => Promise<ToolResult>): Promise<unknown> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const { z } = await import('zod');
  const tools = Object.entries(imageToolSpecs(z)).map(([name, spec]) =>
    sdk.tool(name, spec.description, spec.shape, (args) => call(name, args)),
  );
  return sdk.createSdkMcpServer({ name: 'images', version: '1.0.0', tools });
}
