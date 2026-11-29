// Radar camera: where the map sits on screen (zoom, pan, rotation), as pure functions.
//
// Coordinates:
//   uv      minimap position, 0..1 (u = right, v = down), what the API sends
//   screen  CSS pixels inside the radar canvas, (0, 0) = top-left
//
// The camera looks at a centre point (cu, cv) in uv, magnified by `zoom` (1 = whole map fits the
// viewport) and turned by `rot` radians. Projecting a point:
//   1. offset from the camera centre, in uv            d = (u - cu, v - cv)
//   2. scale to pixels                                 d * size * zoom
//   3. rotate by -rot (turning the map left turns everything on it left)
//   4. move to the middle of the viewport
// `unproject` runs the same steps backwards, which is how a click becomes a map position.

export interface Camera {
  cu: number;
  cv: number;
  zoom: number;
  rot: number; // radians; 0 = north up (the minimap image's own orientation)
}

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;
export const HOME: Camera = { cu: 0.5, cv: 0.5, zoom: 1, rot: 0 };

export interface Viewport {
  w: number; // CSS pixels
  h: number;
}

/** Map pixels per uv unit at zoom 1: the shorter side, so the whole square map always fits. */
const base = (vp: Viewport) => Math.min(vp.w, vp.h);

export function project(cam: Camera, vp: Viewport, u: number, v: number): [number, number] {
  const s = base(vp) * cam.zoom;
  const dx = (u - cam.cu) * s;
  const dy = (v - cam.cv) * s;
  const c = Math.cos(-cam.rot), n = Math.sin(-cam.rot);
  return [vp.w / 2 + dx * c - dy * n, vp.h / 2 + dx * n + dy * c];
}

export function unproject(cam: Camera, vp: Viewport, x: number, y: number): [number, number] {
  const s = base(vp) * cam.zoom;
  const dx = x - vp.w / 2, dy = y - vp.h / 2;
  const c = Math.cos(cam.rot), n = Math.sin(cam.rot); // inverse rotation
  return [cam.cu + (dx * c - dy * n) / s, cam.cv + (dx * n + dy * c) / s];
}

/** The canvas transform that draws uv-space content (the map image) through this camera. */
export function uvTransform(cam: Camera, vp: Viewport): [number, number, number, number, number, number] {
  const s = base(vp) * cam.zoom;
  const c = Math.cos(-cam.rot), n = Math.sin(-cam.rot);
  // matrix [a c e; b d f] such that screen = M * (u, v, 1)
  const a = c * s, b = n * s, cc = -n * s, d = c * s;
  const e = vp.w / 2 - (a * cam.cu + cc * cam.cv);
  const f = vp.h / 2 - (b * cam.cu + d * cam.cv);
  return [a, b, cc, d, e, f];
}

export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/** Keep the camera centre on the map, so you can't pan the map completely out of view. */
export function clampCenter(cam: Camera): Camera {
  // at zoom 1 the centre stays at the middle; zoomed in, it may roam up to the map's edge
  const slack = 0.5 - 0.5 / cam.zoom;
  const lo = 0.5 - slack - 0.05, hi = 0.5 + slack + 0.05;
  return { ...cam, cu: Math.min(hi, Math.max(lo, cam.cu)), cv: Math.min(hi, Math.max(lo, cam.cv)) };
}

/** Zoom by `factor` keeping the map point under screen (x, y) where it is (zoom-to-cursor). */
export function zoomAt(cam: Camera, vp: Viewport, factor: number, x: number, y: number): Camera {
  const zoom = clampZoom(cam.zoom * factor);
  if (zoom === cam.zoom) return cam;
  const [u, v] = unproject(cam, vp, x, y);
  const next = { ...cam, zoom };
  // where that map point would land after zooming, then shift the centre to put it back
  const [u2, v2] = unproject(next, vp, x, y);
  return clampCenter({ ...next, cu: cam.cu + (u - u2), cv: cam.cv + (v - v2) });
}

/** Move the map by a screen-pixel drag (dx, dy). */
export function panBy(cam: Camera, vp: Viewport, dx: number, dy: number): Camera {
  const [u0, v0] = unproject(cam, vp, vp.w / 2, vp.h / 2);
  const [u1, v1] = unproject(cam, vp, vp.w / 2 - dx, vp.h / 2 - dy);
  return clampCenter({ ...cam, cu: cam.cu + (u1 - u0), cv: cam.cv + (v1 - v0) });
}

/** Shortest signed angle from a to b, so rotating 350° -> 10° turns 20°, not 340°. */
export function angleDelta(a: number, b: number): number {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/**
 * One animation step from `cur` towards `target` (exponential smoothing: cover a fixed share of
 * the remaining distance per second, so motion starts fast and settles gently at any frame rate).
 * Returns the new camera and whether it has arrived.
 */
export function ease(cur: Camera, target: Camera, dtSeconds: number, rate = 12): [Camera, boolean] {
  const k = 1 - Math.exp(-rate * dtSeconds);
  const dr = angleDelta(cur.rot, target.rot);
  const next: Camera = {
    cu: cur.cu + (target.cu - cur.cu) * k,
    cv: cur.cv + (target.cv - cur.cv) * k,
    zoom: cur.zoom * Math.pow(target.zoom / cur.zoom, k), // zoom eases in log space: feels even
    rot: cur.rot + dr * k,
  };
  const done =
    Math.abs(target.cu - next.cu) < 1e-4 &&
    Math.abs(target.cv - next.cv) < 1e-4 &&
    Math.abs(Math.log(target.zoom / next.zoom)) < 1e-3 &&
    Math.abs(angleDelta(next.rot, target.rot)) < 1e-3;
  return [done ? target : next, done];
}
