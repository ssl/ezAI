// Computer use (mcp__computer__*): a session operates this Mac's screen, mouse and keyboard. Off unless Settings and the session both switch it on.
import type { ComputerPane, ComputerStatus } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { saveConfig } from '../core/config.ts';
import { type ComputerDriver, ComputerError, type Modifier, type MouseButton, type Point } from '../lib/computer/driver.ts';
import { onImage, type ShotSize, shotSize, toImage, toScreen } from '../lib/computer/geometry.ts';
import { parseKeys } from '../lib/computer/keys.ts';
import { errText } from '../lib/errors.ts';
import type { ToolResult } from '../sessions/browser-tools.ts';
import { type ComputerToolName, computerToolSpecs, READ_ONLY_COMPUTER_TOOLS } from '../sessions/computer-tools.ts';

export interface ComputerService {
  /** This machine has a driver (macOS). */
  supported: boolean;
  /** Supported and switched on in Settings. */
  enabled(): boolean;
  /** `name` is one from sessions/computer-tools.ts; refused unless computer use is on for the daemon and for the session. */
  callTool(sid: string, name: string, args: unknown): Promise<ToolResult>;
  /** Tools Claude may use without asking in every mode: the ones that only look or wait. */
  autoAllowed: string[];
}

const text = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }] });
const failure = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }], isError: true });

/** The modifiers of a click, written like a key combination (`cmd`, `shift+alt`). */
function clickModifiers(spec: string | undefined): Modifier[] {
  if (!spec?.trim()) return [];
  const strokes = parseKeys(spec.trim());
  const [only] = strokes;
  if (strokes.length !== 1 || !only) throw new Error(`modifiers must be one combination, e.g. cmd or shift+alt: ${spec}`);
  // a combination of modifiers only is the last one's key with the others held
  const last = ({ 55: 'cmd', 56: 'shift', 58: 'alt', 59: 'ctrl', 63: 'fn' } as Record<number, Modifier>)[only.code];
  if (!last) throw new Error(`modifiers must be modifier keys only: ${spec}`);
  return [...new Set([...only.modifiers, last])];
}

type Args = Record<string, unknown>;

/** Runs one tool on `driver`; the agent's coordinates are pixels of the screenshot `shotSize` makes. */
async function run(driver: ComputerDriver, name: ComputerToolName, a: Args): Promise<ToolResult> {
  if (name === 'wait') {
    await new Promise((resolve) => setTimeout(resolve, Number(a.seconds) * 1000));
    return text(`waited ${a.seconds} s`);
  }
  const display = await driver.display();
  const size = shotSize(display);
  const at = (x: unknown, y: unknown): Point => {
    const p = { x: Number(x), y: Number(y) };
    if (!onImage(p, size)) throw new Error(`${p.x},${p.y} is outside the screenshot (${size.width}x${size.height})`);
    return toScreen(p, display, size);
  };
  const click = async (button: MouseButton, count: number) => {
    await driver.click(at(a.x, a.y), button, count, clickModifiers(a.modifiers as string | undefined));
    return text(`${count === 2 ? 'double clicked' : button === 'right' ? 'right clicked' : 'clicked'} at ${a.x},${a.y}`);
  };
  switch (name) {
    case 'screenshot': {
      const shot = await driver.screenshot(size);
      return { content: [{ type: 'image', data: shot.data, mimeType: shot.mimeType }, sizeNote(size)] };
    }
    case 'cursor_position': {
      const p = toImage(await driver.cursor(), display, size);
      return text(`${p.x},${p.y}`);
    }
    case 'click':
      return click('left', 1);
    case 'double_click':
      return click('left', 2);
    case 'right_click':
      return click('right', 1);
    case 'move':
      await driver.move(at(a.x, a.y));
      return text(`moved to ${a.x},${a.y}`);
    case 'drag':
      await driver.drag(at(a.from_x, a.from_y), at(a.to_x, a.to_y));
      return text(`dragged from ${a.from_x},${a.from_y} to ${a.to_x},${a.to_y}`);
    case 'type':
      await driver.type(String(a.text));
      return text('typed');
    case 'key':
      await driver.key(parseKeys(String(a.keys)));
      return text(`pressed ${a.keys}`);
    case 'scroll': {
      const n = typeof a.amount === 'number' ? a.amount : 3;
      const d = a.direction;
      await driver.scroll(at(a.x, a.y), d === 'left' ? -n : d === 'right' ? n : 0, d === 'up' ? -n : d === 'down' ? n : 0);
      return text(`scrolled ${d} ${n} at ${a.x},${a.y}`);
    }
  }
}

const sizeNote = (s: ShotSize) => ({ type: 'text' as const, text: `${s.width}x${s.height}` });

export const computerModule: Module = {
  name: 'computer',
  init(app: App) {
    const driver = app.engines.computer;
    const enabled = () => driver !== null && app.config.computerUse === true;

    const status = async (): Promise<ComputerStatus> => {
      if (!driver) return { supported: false, enabled: false, permissions: null };
      // the helper is built on first use only: while off, nothing runs swiftc
      if (!enabled()) return { supported: true, enabled: false, permissions: null };
      try {
        return { supported: true, enabled: enabled(), permissions: await driver.permissions() };
      } catch (e) {
        return { supported: true, enabled: enabled(), permissions: null, error: errText(e) };
      }
    };

    app.op('computer.status', { scope: 'sessions', handler: status });
    app.op('computer.set', {
      scope: 'admin',
      params: S.obj({ enabled: S.bool() }),
      audit: (p: { enabled: boolean }) => `computer use ${p.enabled ? 'on' : 'off'}`,
      handler: (p: { enabled: boolean }, { client }) => {
        if (p.enabled && !driver) throw new ProtoErr('unavailable', 'computer use needs macOS');
        // a phone or another computer may switch it off, never on
        if (p.enabled && client.remote) throw new ProtoErr('forbidden', 'computer use can only be switched on at this computer');
        app.config.computerUse = p.enabled;
        saveConfig(app.config);
        app.emit('computer.updated', { enabled: enabled() }, 'sessions');
        return status();
      },
    });
    app.op('computer.openSettings', {
      scope: 'admin',
      params: S.obj({ pane: S.str({ enum: ['screen', 'accessibility'] }) }),
      handler: async (p: { pane: ComputerPane }, { client }) => {
        if (!driver) throw new ProtoErr('unavailable', 'computer use needs macOS');
        if (client.remote) throw new ProtoErr('forbidden', 'System Settings opens only at this computer');
        await driver.openSettings(p.pane);
        return {};
      },
    });

    let zod: ReturnType<typeof computerToolSpecs> | null = null;
    const specs = async () => {
      if (!zod) zod = computerToolSpecs((await import('zod')).z);
      return zod;
    };

    app.services.computer = {
      supported: driver !== null,
      enabled,
      autoAllowed: READ_ONLY_COMPUTER_TOOLS,
      async callTool(sid, name, raw) {
        // checked at every call: Settings or the session may have switched it off during the turn
        if (!driver || !enabled()) return failure('Computer use is off in ezAI Settings.');
        if (!app.services.sessions?.computer(sid)) return failure('Computer use is off for this session.');
        const all = await specs();
        if (!Object.hasOwn(all, name)) return failure(`unknown computer tool ${name}`);
        const tool = name as ComputerToolName;
        const { z } = await import('zod');
        const parsed = z.object(all[tool].shape).safeParse(raw ?? {});
        if (!parsed.success) return failure(`bad arguments: ${parsed.error.message}`);
        try {
          return await run(driver, tool, parsed.data);
        } catch (e) {
          if (e instanceof ComputerError) return failure(e.message);
          return failure(errText(e));
        }
      },
    };
  },
};
