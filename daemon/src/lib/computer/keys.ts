import type { KeyStroke, Modifier } from './driver.ts';

const MAX_STROKES = 32;

const MODIFIERS: Record<string, Modifier> = {
  cmd: 'cmd',
  command: 'cmd',
  meta: 'cmd',
  super: 'cmd',
  win: 'cmd',
  '⌘': 'cmd',
  ctrl: 'ctrl',
  control: 'ctrl',
  ctl: 'ctrl',
  '^': 'ctrl',
  alt: 'alt',
  option: 'alt',
  opt: 'alt',
  '⌥': 'alt',
  shift: 'shift',
  '⇧': 'shift',
  fn: 'fn',
};

const MODIFIER_CODES: Record<Modifier, number> = { cmd: 55, shift: 56, alt: 58, ctrl: 59, fn: 63 };

// macOS ANSI virtual key codes (kVK_*)
const CODES: Record<string, number> = {
  a: 0,
  s: 1,
  d: 2,
  f: 3,
  h: 4,
  g: 5,
  z: 6,
  x: 7,
  c: 8,
  v: 9,
  b: 11,
  q: 12,
  w: 13,
  e: 14,
  r: 15,
  y: 16,
  t: 17,
  '1': 18,
  '2': 19,
  '3': 20,
  '4': 21,
  '6': 22,
  '5': 23,
  '=': 24,
  '9': 25,
  '7': 26,
  '-': 27,
  '8': 28,
  '0': 29,
  ']': 30,
  o: 31,
  u: 32,
  '[': 33,
  i: 34,
  p: 35,
  l: 37,
  j: 38,
  "'": 39,
  k: 40,
  ';': 41,
  '\\': 42,
  ',': 43,
  '/': 44,
  n: 45,
  m: 46,
  '.': 47,
  '`': 50,
  minus: 27,
  equal: 24,
  equals: 24,
  bracketleft: 33,
  bracketright: 30,
  backslash: 42,
  semicolon: 41,
  apostrophe: 39,
  quote: 39,
  comma: 43,
  period: 47,
  slash: 44,
  grave: 50,
  backtick: 50,
  return: 36,
  enter: 36,
  kp_enter: 76,
  kpenter: 76,
  keypad_enter: 76,
  tab: 48,
  space: 49,
  backspace: 51,
  // the key labeled delete on a Mac keyboard deletes backwards; forward delete is forwarddelete or del
  delete: 51,
  forwarddelete: 117,
  del: 117,
  escape: 53,
  esc: 53,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  pageup: 116,
  page_up: 116,
  prior: 116,
  pagedown: 121,
  page_down: 121,
  next: 121,
  home: 115,
  end: 119,
  capslock: 57,
  caps_lock: 57,
  help: 114,
  insert: 114,
  volumeup: 72,
  volumedown: 73,
  mute: 74,
  xf86audioraisevolume: 72,
  xf86audiolowervolume: 73,
  xf86audiomute: 74,
  kp_0: 82,
  kp_1: 83,
  kp_2: 84,
  kp_3: 85,
  kp_4: 86,
  kp_5: 87,
  kp_6: 88,
  kp_7: 89,
  kp_8: 91,
  kp_9: 92,
  kp_decimal: 65,
  kp_multiply: 67,
  kp_add: 69,
  kp_divide: 75,
  kp_subtract: 78,
  kp_equal: 81,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
  f13: 105,
  f14: 107,
  f15: 113,
  f16: 106,
  f17: 64,
  f18: 79,
  f19: 80,
  f20: 90,
};

// characters typed with shift on a US layout, by the base key they are on
const SHIFTED: Record<string, string> = {
  '!': '1',
  exclam: '1',
  '@': '2',
  at: '2',
  '#': '3',
  numbersign: '3',
  $: '4',
  dollar: '4',
  '%': '5',
  percent: '5',
  asciicircum: '6',
  '&': '7',
  ampersand: '7',
  '*': '8',
  asterisk: '8',
  '(': '9',
  parenleft: '9',
  ')': '0',
  parenright: '0',
  _: '-',
  underscore: '-',
  plus: '=',
  '{': '[',
  braceleft: '[',
  '}': ']',
  braceright: ']',
  '|': '\\',
  bar: '\\',
  ':': ';',
  colon: ';',
  '"': "'",
  quotedbl: "'",
  '<': ',',
  less: ',',
  '>': '.',
  greater: '.',
  '?': '/',
  question: '/',
  '~': '`',
  asciitilde: '`',
};

function modifierOf(name: string): Modifier | undefined {
  // xdotool names a side, as in Shift_L or Super_R
  return MODIFIERS[name] ?? MODIFIERS[name.replace(/_[lr]$/, '')];
}

function keyOf(name: string): { code: number; shift: boolean } | undefined {
  const code = CODES[name];
  if (code !== undefined) return { code, shift: false };
  const base = SHIFTED[name];
  return base === undefined ? undefined : { code: CODES[base] as number, shift: true };
}

/** Parses key combos such as `cmd+space`, `ctrl+shift+t` or `cmd+a BackSpace`: combos separated by spaces, keys within one by `+`. */
export function parseKeys(spec: string): KeyStroke[] {
  const combos = spec.trim().split(/\s+/).filter(Boolean);
  if (combos.length === 0) throw new Error('No keys given');
  if (combos.length > MAX_STROKES) throw new Error(`At most ${MAX_STROKES} key presses at once`);
  return combos.map((combo) => {
    const modifiers: Modifier[] = [];
    let key: { code: number; shift: boolean } | undefined;
    for (const part of combo.split('+')) {
      const name = part.toLowerCase();
      if (!name) throw new Error(`Empty key in "${combo}"; write plus for the + key`);
      const mod = modifierOf(name);
      if (mod) {
        if (!modifiers.includes(mod)) modifiers.push(mod);
        continue;
      }
      if (key) throw new Error(`More than one key in "${combo}"`);
      key = keyOf(name);
      if (!key) throw new Error(`Unknown key "${part}"`);
    }
    if (!key) {
      const own = modifiers.pop() as Modifier;
      return { code: MODIFIER_CODES[own], modifiers };
    }
    if (key.shift && !modifiers.includes('shift')) modifiers.push('shift');
    return { code: key.code, modifiers };
  });
}
