// The computer use tools Claude sees (mcp__computer__*). Every call goes through `call`, so the daemon, never the engine's process, drives the screen.
import type { ToolResult } from './browser-tools.ts';

type Zod = typeof import('zod').z;

const tool = (name: string) => `mcp__computer__${name}`;
/** Tools that only look or wait; they run unasked in every mode. */
export const READ_ONLY_COMPUTER_TOOLS = ['screenshot', 'cursor_position', 'wait'].map(tool);
export const isComputerTool = (name: string): boolean => name.startsWith('mcp__computer__');

/** Every computer tool, in the order Claude gets them. Coordinates are pixels of the last screenshot. */
export function computerToolSpecs(z: Zod) {
  const at = { x: z.number().describe('Pixels from the left of the screenshot'), y: z.number().describe('Pixels from the top') };
  const modifiers = z.string().optional().describe('Keys held during the click, e.g. cmd or shift+alt');
  return {
    screenshot: {
      description:
        "Screenshot of the user's main display. Other tools take coordinates in this image's pixels. Take one before acting and after, to see the result.",
      shape: {},
    },
    cursor_position: { description: 'Where the mouse pointer is, in screenshot pixels.', shape: {} },
    click: { description: 'Left click at x,y.', shape: { ...at, modifiers } },
    double_click: { description: 'Double click at x,y.', shape: { ...at, modifiers } },
    right_click: { description: 'Right click at x,y.', shape: { ...at, modifiers } },
    move: { description: 'Move the mouse pointer to x,y without clicking.', shape: at },
    drag: {
      description: 'Press the left button at from_x,from_y, move to to_x,to_y and release.',
      shape: { from_x: z.number(), from_y: z.number(), to_x: z.number(), to_y: z.number() },
    },
    type: { description: 'Type text at the keyboard focus.', shape: { text: z.string().max(5000) } },
    key: {
      description: 'Press a key or combination, e.g. Return, cmd+space, ctrl+shift+t. Several separated by spaces are pressed in turn.',
      shape: { keys: z.string().max(500) },
    },
    scroll: {
      description: 'Scroll at x,y by amount wheel steps (default 3).',
      shape: {
        ...at,
        direction: z.enum(['up', 'down', 'left', 'right']),
        amount: z.number().int().min(1).max(50).optional(),
      },
    },
    wait: {
      description: 'Wait for a number of seconds (at most 30), e.g. for an app to open.',
      shape: { seconds: z.number().min(0).max(30) },
    },
  };
}

export type ComputerToolName = keyof ReturnType<typeof computerToolSpecs>;

/** When `call` rejects, Claude gets the error as the tool's result. */
export async function buildComputerMcp(call: (name: string, args: unknown) => Promise<ToolResult>): Promise<unknown> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const { z } = await import('zod');
  const tools = Object.entries(computerToolSpecs(z)).map(([name, spec]) =>
    sdk.tool(name, spec.description, spec.shape, (args) => call(name, args)),
  );
  return sdk.createSdkMcpServer({ name: 'computer', version: '1.0.0', tools });
}
