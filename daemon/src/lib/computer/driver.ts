// What computer use needs from the operating system. The real one is macOS only (./mac.ts); tests inject a fake through `startDaemon({ engines })`.

export interface ComputerPermissions {
  /** Screen Recording of the process that runs the helper. */
  screen: boolean;
  /** Accessibility (posting mouse and keyboard events). */
  accessibility: boolean;
}

/** The main display in global screen points; `scale` is pixels per point (2 on Retina). */
export interface Display {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

export interface Point {
  x: number;
  y: number;
}

export type MouseButton = 'left' | 'right' | 'middle';
export type Modifier = 'cmd' | 'shift' | 'alt' | 'ctrl' | 'fn';
/** One key press: a macOS virtual key code with the modifiers held down for it. */
export interface KeyStroke {
  code: number;
  modifiers: Modifier[];
}
export type SettingsPane = 'screen' | 'accessibility';

export type ComputerErrorKind = 'screen' | 'accessibility' | 'helper';

/** A refusal the agent and the user can act on: a missing permission, or a helper that could not be built or run. */
export class ComputerError extends Error {
  readonly kind: ComputerErrorKind;
  constructor(kind: ComputerErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

/** Coordinates are global screen points. Actions that post events throw ComputerError('accessibility') when that permission is missing. */
export interface ComputerDriver {
  /** Read-only; posts no event and captures nothing. */
  permissions(): Promise<ComputerPermissions>;
  /** Read-only. */
  display(): Promise<Display>;
  /** The main display scaled to exactly `size` pixels. Throws ComputerError('screen') without Screen Recording. */
  screenshot(size: { width: number; height: number }): Promise<{ data: string; mimeType: string }>;
  cursor(): Promise<Point>;
  move(p: Point): Promise<void>;
  click(p: Point, button: MouseButton, count: number, modifiers: Modifier[]): Promise<void>;
  drag(from: Point, to: Point): Promise<void>;
  /** Wheel ticks; positive `dy` scrolls down, positive `dx` right. */
  scroll(p: Point, dx: number, dy: number): Promise<void>;
  key(strokes: KeyStroke[]): Promise<void>;
  type(text: string): Promise<void>;
  /** Opens the System Settings pane where the user grants the permission. */
  openSettings(pane: SettingsPane): Promise<void>;
}
