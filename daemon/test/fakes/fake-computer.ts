// A screen, mouse and keyboard that only write down what they were asked: tests never move the real pointer or capture the real screen.
import {
  type ComputerDriver,
  ComputerError,
  type ComputerPermissions,
  type Display,
  type KeyStroke,
  type Point,
  type SettingsPane,
} from '../../src/lib/computer/driver.ts';

/** A 1x1 PNG. */
export const FAKE_SHOT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

export type FakeCall =
  | { op: 'screenshot'; size: { width: number; height: number } }
  | { op: 'cursor' }
  | { op: 'move'; p: Point }
  | { op: 'click'; p: Point; button: string; count: number; modifiers: string[] }
  | { op: 'drag'; from: Point; to: Point }
  | { op: 'scroll'; p: Point; dx: number; dy: number }
  | { op: 'key'; strokes: KeyStroke[] }
  | { op: 'type'; text: string }
  | { op: 'openSettings'; pane: SettingsPane };

export interface FakeComputer extends ComputerDriver {
  calls: FakeCall[];
  perms: ComputerPermissions;
  screen: Display;
  pointer: Point;
}

/** A 1512x982 point Retina display at the origin, both permissions granted unless `perms` says otherwise. */
export function fakeComputer(perms: Partial<ComputerPermissions> = {}): FakeComputer {
  const calls: FakeCall[] = [];
  const f: FakeComputer = {
    calls,
    perms: { screen: true, accessibility: true, ...perms },
    screen: { x: 0, y: 0, width: 1512, height: 982, scale: 2 },
    pointer: { x: 756, y: 491 },
    permissions: async () => ({ ...f.perms }),
    display: async () => ({ ...f.screen }),
    async screenshot(size) {
      if (!f.perms.screen) throw new ComputerError('screen', 'Screen Recording permission is missing (fake)');
      calls.push({ op: 'screenshot', size });
      return { data: FAKE_SHOT, mimeType: 'image/png' };
    },
    async cursor() {
      calls.push({ op: 'cursor' });
      return { ...f.pointer };
    },
    async move(p) {
      act();
      calls.push({ op: 'move', p });
    },
    async click(p, button, count, modifiers) {
      act();
      calls.push({ op: 'click', p, button, count, modifiers });
    },
    async drag(from, to) {
      act();
      calls.push({ op: 'drag', from, to });
    },
    async scroll(p, dx, dy) {
      act();
      calls.push({ op: 'scroll', p, dx, dy });
    },
    async key(strokes) {
      act();
      calls.push({ op: 'key', strokes });
    },
    async type(text) {
      act();
      calls.push({ op: 'type', text });
    },
    async openSettings(pane) {
      calls.push({ op: 'openSettings', pane });
    },
  };
  const act = () => {
    if (!f.perms.accessibility) throw new ComputerError('accessibility', 'Accessibility permission is missing (fake)');
  };
  return f;
}
