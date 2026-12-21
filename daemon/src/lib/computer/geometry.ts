// The agent sees the screen as a downscaled image and gives coordinates in that image's pixels; events go out in screen points.
import type { Display, Point } from './driver.ts';

/** Long edge and pixel count past which Claude downscales an image itself, losing the precision of the coordinates it gives. */
export const MAX_EDGE = 1568;
export const MAX_PIXELS = 1_150_000;

export interface ShotSize {
  width: number;
  height: number;
}

/** The size the screenshot is sent at: the display in points, scaled down to fit both limits, never up. */
export function shotSize(d: Display, maxEdge = MAX_EDGE, maxPixels = MAX_PIXELS): ShotSize {
  const f = Math.min(1, maxEdge / Math.max(d.width, d.height), Math.sqrt(maxPixels / (d.width * d.height)));
  return { width: Math.max(1, Math.floor(d.width * f)), height: Math.max(1, Math.floor(d.height * f)) };
}

/** Whether `p` lies on the image of `size`. */
export function onImage(p: Point, size: ShotSize): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.y >= 0 && p.x < size.width && p.y < size.height;
}

/** A point of the image of `size` to the global screen point it shows. */
export function toScreen(p: Point, d: Display, size: ShotSize = shotSize(d)): Point {
  return { x: d.x + (p.x * d.width) / size.width, y: d.y + (p.y * d.height) / size.height };
}

/** A global screen point to the pixel of the image of `size` (rounded), as the agent would give it. */
export function toImage(p: Point, d: Display, size: ShotSize = shotSize(d)): Point {
  return { x: Math.round(((p.x - d.x) * size.width) / d.width), y: Math.round(((p.y - d.y) * size.height) / d.height) };
}
