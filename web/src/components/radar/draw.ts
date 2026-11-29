// Radar renderer: paints one frame of the radar onto a 2D canvas and returns what can be clicked.
//
// Everything is drawn in *screen space*: each map point is projected through the camera first,
// so markers and labels keep a constant, readable size and stay upright at any zoom or rotation.
// Only the map image itself is drawn through the camera transform (it should scale and turn).
//
// Layers, bottom to top: map image -> objectives (sites) -> callout labels -> events (kills,
// deaths, utility, plants) -> area box -> waypoints -> players -> radar ring.

import type { MapInfo, ReplayEvent, ReplayKind } from "../../api";
import { project, uvTransform, type Camera, type Viewport } from "./camera";
import { calloutName, cluster, initials, type PlayerState, type Site } from "./intel";

export const ALLY = "#22d3ee";
export const ENEMY = "#ff4655";
export const WAYPOINT = "#b69cff";
const INK = "rgba(8, 13, 19, 0.88)"; // marker body: dark glass
const TEXT = "#ece8e1";
const DEAD = "#8b978f";
const DISPLAY_FONT = '"Barlow Condensed", "Arial Narrow", system-ui, sans-serif';

export const FADE_S = 6; // live view: how long an event stays visible
export const ENEMY_MEMORY_S = 12; // how long a seen enemy stays on the radar after the last sighting
const STALE_S = 5; // after this, a contact's ring turns dashed: "this is old information"

export type Mode = "live" | "buildup" | "clusters";

export interface Display {
  players: boolean;
  threats: boolean;
  objectives: boolean;
  callouts: boolean;
  waypoints: boolean;
}

export interface Waypoint {
  id: number;
  u: number;
  v: number;
}

export interface Area { u1: number; v1: number; u2: number; v2: number }

export type Target =
  | { type: "player"; key: string }
  | { type: "group"; u: number; v: number; keys: string[] }
  | { type: "cluster"; u: number; v: number; events: ReplayEvent[] }
  | { type: "event"; e: ReplayEvent }
  | { type: "waypoint"; id: number }
  | { type: "site"; letter: string };

export interface Hit {
  x: number;
  y: number;
  r: number;
  target: Target;
}

export interface Scene {
  vp: Viewport;
  dpr: number;
  cam: Camera;
  img: HTMLImageElement | null;
  circle: boolean;
  map: MapInfo;
  sites: Site[];
  events: ReplayEvent[];
  colors: Record<ReplayKind, string>;
  t: number;
  mode: Mode;
  many: boolean; // all rounds overlaid
  reduced: boolean;
  area: Area | null;
  display: Display;
  players: PlayerState[];
  focus: string | null; // track key of the followed player
  selected: Target | null;
  hovered: Target | null;
  waypoints: Waypoint[];
  metresPerUv: number | null;
  pulse: number; // wall-clock seconds, for the focus halo
}

export const trackKey = (p: { track: { team: string; name: string } }) => `${p.track.team}|${p.track.name}`;

const sameTarget = (a: Target | null, b: Target) =>
  !!a && a.type === b.type &&
  ((a.type === "player" && b.type === "player" && a.key === b.key) ||
    (a.type === "waypoint" && b.type === "waypoint" && a.id === b.id) ||
    (a.type === "site" && b.type === "site" && a.letter === b.letter) ||
    (a.type === "event" && b.type === "event" && a.e === b.e));

/** Paint the frame; returns click targets (topmost last) for hit-testing. */
export function drawRadar(ctx: CanvasRenderingContext2D, s: Scene): Hit[] {
  const { vp, cam, dpr } = s;
  const hits: Hit[] = [];
  const P = (u: number, v: number) => project(cam, vp, u, v);
  const scale = Math.min(vp.w, vp.h) * cam.zoom; // pixels per uv unit
  const R = Math.min(15, 10 + 1.6 * Math.log2(cam.zoom)); // player marker radius: grows a little with zoom

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, vp.w, vp.h);
  const cx = vp.w / 2, cy = vp.h / 2, ringR = Math.min(vp.w, vp.h) / 2 - 3;

  ctx.save();
  if (s.circle) {
    ctx.beginPath();
    ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
    ctx.clip();
    const bg = ctx.createRadialGradient(cx, cy * 0.8, 0, cx, cy, ringR);
    bg.addColorStop(0, "#13202c");
    bg.addColorStop(1, "#070c11");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, vp.w, vp.h);
  }

  // ---- map image, through the camera ----
  if (s.img && s.img.complete && s.img.naturalWidth > 0) {
    const [a, b, c, d, e, f] = uvTransform(cam, vp);
    ctx.setTransform(a * dpr, b * dpr, c * dpr, d * dpr, e * dpr, f * dpr);
    ctx.globalAlpha = 0.88;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(s.img, 0, 0, 1, 1);
    ctx.globalAlpha = 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // faint tactical grid (every 10% of the map), only once zoomed in enough to need bearings
  if (cam.zoom >= 1.8) {
    ctx.strokeStyle = "rgba(255, 255, 255, 0.045)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= 10; i++) {
      const g = i / 10;
      let [x1, y1] = P(g, 0), [x2, y2] = P(g, 1);
      ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
      [x1, y1] = P(0, g); [x2, y2] = P(1, g);
      ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
    }
    ctx.stroke();
  }

  const placed: [number, number, number, number][] = []; // label boxes, for collision avoidance
  const free = (x: number, y: number, w: number, h: number) =>
    !placed.some(([px, py, pw, ph]) => x < px + pw && x + w > px && y < py + ph && y + h > py);

  // ---- objectives: bomb sites ----
  const plantedSites = new Set<string>();
  if (!s.many) {
    for (const e of s.events) {
      if (e[1] > s.t) break;
      if (e[2] === "plant") plantedSites.add(nearestSite(s.sites, e[3], e[4]));
    }
  }
  if (s.display.objectives) {
    for (const site of s.sites) {
      const [x, y] = P(site.u, site.v);
      const zone = 0.055 * scale;
      const hot = plantedSites.has(site.letter);
      ctx.beginPath();
      ctx.arc(x, y, zone, 0, Math.PI * 2);
      ctx.fillStyle = hot ? "rgba(255, 70, 85, 0.10)" : "rgba(255, 255, 255, 0.035)";
      ctx.fill();
      ctx.setLineDash([4, 5]);
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = hot ? "rgba(255, 70, 85, 0.6)" : "rgba(255, 255, 255, 0.22)";
      ctx.stroke();
      ctx.setLineDash([]);
      const sel = sameTarget(s.selected, { type: "site", letter: site.letter });
      badge(ctx, x, y, 12, site.letter, hot ? ENEMY : TEXT, sel);
      placed.push([x - 14, y - 14, 28, 28]);
      hits.push({ x, y, r: 15, target: { type: "site", letter: site.letter } });
    }
  }

  // ---- callout labels: upright, skipped where they would overlap ----
  if (s.display.callouts) {
    ctx.font = `600 ${cam.zoom >= 2 ? 13 : 11.5}px ${DISPLAY_FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const order = [...s.map.callouts]
      .filter((c) => !(s.display.objectives && c.region === "Site"))
      .sort((a, b) => calloutName(a).length - calloutName(b).length);
    for (const c of order) {
      const [x, y] = P(c.u, c.v);
      if (x < -40 || y < -20 || x > vp.w + 40 || y > vp.h + 20) continue;
      const text = calloutName(c).toUpperCase();
      const w = ctx.measureText(text).width + 8, h = 16;
      if (!free(x - w / 2, y - h / 2, w, h)) continue;
      placed.push([x - w / 2, y - h / 2, w, h]);
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(5, 9, 13, 0.85)";
      ctx.strokeText(text, x, y);
      ctx.fillStyle = "rgba(236, 232, 225, 0.82)";
      ctx.fillText(text, x, y);
    }
  }

  // ---- events ----
  drawEvents(ctx, s, P, hits);

  // ---- area box (axis-aligned on the map, so it turns with the map) ----
  if (s.area) {
    const a = s.area;
    const pts = [P(a.u1, a.v1), P(a.u2, a.v1), P(a.u2, a.v2), P(a.u1, a.v2)];
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.fillStyle = "rgba(255, 255, 255, 0.06)";
    ctx.fill();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // ---- waypoints: numbered pins joined by a route ----
  if (s.display.waypoints && s.waypoints.length) {
    const pts = s.waypoints.map((w) => P(w.u, w.v));
    if (pts.length > 1) {
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.strokeStyle = "rgba(182, 156, 255, 0.75)";
      ctx.lineWidth = 2;
      ctx.setLineDash([7, 6]);
      ctx.stroke();
      ctx.setLineDash([]);
      if (s.metresPerUv) {
        let m = 0;
        for (let i = 1; i < s.waypoints.length; i++)
          m += Math.hypot(s.waypoints[i].u - s.waypoints[i - 1].u, s.waypoints[i].v - s.waypoints[i - 1].v) * s.metresPerUv;
        const [lx, ly] = pts[pts.length - 1];
        pill(ctx, lx, ly + 24, `${Math.round(m)} m route`, WAYPOINT);
      }
    }
    s.waypoints.forEach((w, i) => {
      const [x, y] = pts[i];
      pin(ctx, x, y, String(i + 1), sameTarget(s.selected, { type: "waypoint", id: w.id }));
      hits.push({ x, y: y - 10, r: 12, target: { type: "waypoint", id: w.id } });
    });
  }

  // ---- players: last known positions ----
  if (s.players.length) drawPlayers(ctx, s, P, R, hits);

  ctx.restore();

  // ---- radar ring: bearings that turn with the map, plus range rings ----
  if (s.circle) {
    ctx.save();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.07)";
    ctx.lineWidth = 1;
    for (const k of [1 / 3, 2 / 3]) {
      ctx.beginPath();
      ctx.arc(cx, cy, ringR * k, 0, Math.PI * 2);
      ctx.stroke();
    }
    const edge = ctx.createRadialGradient(cx, cy, ringR * 0.72, cx, cy, ringR);
    edge.addColorStop(0, "rgba(5, 9, 13, 0)");
    edge.addColorStop(1, "rgba(5, 9, 13, 0.55)");
    ctx.fillStyle = edge;
    ctx.beginPath();
    ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(236, 232, 225, 0.28)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    for (let deg = 0; deg < 360; deg += 15) {
      const a = (deg * Math.PI) / 180 - Math.PI / 2 - cam.rot;
      const long = deg % 90 === 0;
      const r1 = ringR - (long ? 10 : 5);
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      ctx.lineTo(cx + Math.cos(a) * ringR, cy + Math.sin(a) * ringR);
      ctx.strokeStyle = long ? "rgba(236, 232, 225, 0.6)" : "rgba(236, 232, 225, 0.25)";
      ctx.stroke();
    }
    const n = -Math.PI / 2 - cam.rot;
    ctx.font = `700 13px ${DISPLAY_FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#ff4655";
    ctx.fillText("N", cx + Math.cos(n) * (ringR - 20), cy + Math.sin(n) * (ringR - 20));
    ctx.restore();
  }
  return hits;
}

function nearestSite(sites: Site[], u: number, v: number): string {
  let best = "", d = Infinity;
  for (const s of sites) {
    const k = (s.u - u) ** 2 + (s.v - v) ** 2;
    if (k < d) { d = k; best = s.letter; }
  }
  return best;
}

type Proj = (u: number, v: number) => [number, number];

function drawEvents(ctx: CanvasRenderingContext2D, s: Scene, P: Proj, hits: Hit[]) {
  const { t, mode, many, reduced, colors } = s;
  const visible: ReplayEvent[] = [];
  for (const e of s.events) {
    if (e[1] > t) break; // sorted by time: nothing later is visible yet
    visible.push(e);
  }

  if (mode === "clusters") {
    // group overlapping events; a bubble shows how many and, as a ring, what kind
    // merge distance (44 px) > the largest bubble's diameter (2 x 21), so bubbles never overlap
    const groups = cluster(visible, (e) => P(e[3], e[4]), 44);
    for (const g of groups) {
      if (g.items.length < 3) {
        for (const e of g.items) mark(ctx, s, e, ...P(e[3], e[4]), 0.85, 0, hits, P);
        continue;
      }
      const counts: Partial<Record<ReplayKind, number>> = {};
      for (const e of g.items) counts[e[2]] = (counts[e[2]] ?? 0) + 1;
      const r = Math.min(21, 8 + 1.6 * Math.sqrt(g.items.length));
      ctx.beginPath();
      ctx.arc(g.x, g.y, r, 0, Math.PI * 2);
      ctx.fillStyle = INK;
      ctx.fill();
      // ring: one arc per kind, sized by its share
      let a0 = -Math.PI / 2;
      ctx.lineWidth = 4;
      for (const k of ["kill", "death", "util", "plant", "defuse"] as ReplayKind[]) {
        const n = counts[k] ?? 0;
        if (!n) continue;
        const a1 = a0 + (n / g.items.length) * Math.PI * 2;
        ctx.beginPath();
        ctx.arc(g.x, g.y, r - 2, a0, a1);
        ctx.strokeStyle = colors[k];
        ctx.stroke();
        a0 = a1;
      }
      const hovered = s.hovered?.type === "cluster" && Math.hypot(s.hovered.u - g.x, s.hovered.v - g.y) < 0.5;
      if (hovered) {
        ctx.beginPath();
        ctx.arc(g.x, g.y, r + 3, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(255,255,255,0.8)";
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.font = `700 ${r > 15 ? 14 : 12}px ${DISPLAY_FONT}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = TEXT;
      ctx.fillText(String(g.items.length), g.x, g.y + 1);
      // remember the cluster's centre in uv, so clicking it can zoom in there
      const u = g.items.reduce((a, e) => a + e[3], 0) / g.items.length;
      const v = g.items.reduce((a, e) => a + e[4], 0) / g.items.length;
      hits.push({ x: g.x, y: g.y, r: r + 2, target: { type: "cluster", u, v, events: g.items } });
    }
    return;
  }

  for (const e of visible) {
    const [, et, kind] = e;
    const age = t - et;
    let alpha: number;
    if (mode === "buildup") alpha = many ? 0.35 : 0.85;
    else if (kind === "plant" || kind === "defuse") alpha = age < 40 ? 1 : 0; // plants stay a while
    else alpha = Math.max(0, 1 - age / FADE_S);
    if (alpha <= 0) continue;
    const [x, y] = P(e[3], e[4]);
    if (x < -30 || y < -30 || x > s.vp.w + 30 || y > s.vp.h + 30) continue;
    mark(ctx, s, e, x, y, alpha, age, hits, P);
  }
  void reduced;
}

/** One event mark: X for kills/deaths (with a tracer), dot for utility, diamond for spike. */
function mark(
  ctx: CanvasRenderingContext2D, s: Scene, e: ReplayEvent, x: number, y: number,
  alpha: number, age: number, hits: Hit[], P: Proj,
) {
  const [, , kind, , , us, vs] = e;
  const dense = s.many && s.mode !== "live";
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = ctx.fillStyle = s.colors[kind];
  if ((kind === "kill" || kind === "death") && us !== null && vs !== null && (s.mode === "live" || !s.many)) {
    // tracer from shooter to victim, drawn out over the first 0.35 s
    const grow = s.mode === "live" ? Math.min(1, age / 0.35) : 1;
    const [sx, sy] = P(us, vs);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx + (x - sx) * grow, sy + (y - sy) * grow);
    ctx.stroke();
  }
  if (kind === "kill" || kind === "death") {
    const r = dense ? 3 : 6;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r);
    ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r);
    ctx.stroke();
    // a short ping when it happens: the eye catches new fights
    if (s.mode === "live" && !s.reduced && age < 0.7) {
      ctx.globalAlpha = alpha * (1 - age / 0.7);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(x, y, 8 + age * 26, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else if (kind === "util") {
    ctx.beginPath();
    ctx.arc(x, y, dense ? 2 : 4, 0, Math.PI * 2);
    ctx.fill();
  } else {
    const d = 8;
    ctx.beginPath();
    ctx.moveTo(x, y - d); ctx.lineTo(x + d, y); ctx.lineTo(x, y + d); ctx.lineTo(x - d, y);
    ctx.closePath();
    ctx.fill();
    if (s.mode === "live" && !s.reduced && age < 3) {
      ctx.globalAlpha = alpha * (1 - age / 3);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, d + age * 14, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  if (sameTarget(s.selected, { type: "event", e })) {
    ctx.beginPath();
    ctx.arc(x, y, 11, 0, Math.PI * 2);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  hits.push({ x, y, r: 9, target: { type: "event", e } });
}

function drawPlayers(ctx: CanvasRenderingContext2D, s: Scene, P: Proj, R: number, hits: Hit[]) {
  const shown = s.players.filter((p) =>
    p.track.team === "ally"
      ? s.display.players
      : s.display.threats && (!p.alive || p.age < ENEMY_MEMORY_S),
  );
  const pos = new Map(shown.map((p) => [trackKey(p), P(p.u, p.v)]));

  // dead first (underneath), then the living
  for (const p of shown.filter((q) => !q.alive)) {
    const [x, y] = pos.get(trackKey(p))!;
    deadMark(ctx, x, y, p.track.team === "ally" ? ALLY : ENEMY, p.track.team === "ally" ? initials(p.track.name) : "");
    hits.push({ x, y, r: 9, target: { type: "player", key: trackKey(p) } });
  }

  const living = shown.filter((p) => p.alive);
  const focus = living.find((p) => trackKey(p) === s.focus);
  // overlapping contacts of one team merge into a group badge (the followed player never does)
  for (const team of ["enemy", "ally"] as const) {
    const members = living.filter((p) => p.track.team === team && p !== focus);
    for (const g of cluster(members, (p) => pos.get(trackKey(p))!, R * 1.7)) {
      if (g.items.length === 1) {
        contact(ctx, s, g.items[0], ...pos.get(trackKey(g.items[0]))!, R, false);
        hits.push({ x: g.x, y: g.y, r: R + 2, target: { type: "player", key: trackKey(g.items[0]) } });
      } else {
        group(ctx, g.x, g.y, R, g.items.length, team === "ally" ? ALLY : ENEMY);
        const u = g.items.reduce((a, p) => a + p.u, 0) / g.items.length;
        const v = g.items.reduce((a, p) => a + p.v, 0) / g.items.length;
        hits.push({ x: g.x, y: g.y, r: R + 4, target: { type: "group", u, v, keys: g.items.map(trackKey) } });
      }
    }
  }
  if (focus) {
    const [x, y] = pos.get(trackKey(focus))!;
    contact(ctx, s, focus, x, y, R + 2, true);
    hits.push({ x, y, r: R + 4, target: { type: "player", key: trackKey(focus) } });
  }
}

/** A living player: avatar badge (initials), facing wedge, freshness, name when it helps. */
function contact(ctx: CanvasRenderingContext2D, s: Scene, p: PlayerState, x: number, y: number, R: number, focused: boolean) {
  const ally = p.track.team === "ally";
  const color = ally ? ALLY : ENEMY;
  // older information fades: full strength for 4 s, then down to 45% (allies) / gone (enemies)
  const fade = ally
    ? p.age < 4 ? 1 : Math.max(0.45, 1 - (p.age - 4) / 20)
    : p.age < 4 ? 1 : Math.max(0.15, 1 - (p.age - 4) / (ENEMY_MEMORY_S - 4));
  const key = trackKey(p);
  const selected = sameTarget(s.selected, { type: "player", key });
  const hovered = sameTarget(s.hovered, { type: "player", key });
  ctx.save();
  ctx.globalAlpha = fade;

  const screenHeading = p.heading === null ? null : p.heading - s.cam.rot;
  if (screenHeading !== null) {
    if (focused) {
      // view cone: which way the followed player last faced
      const cone = ctx.createRadialGradient(x, y, R, x, y, R + 70);
      cone.addColorStop(0, "rgba(34, 211, 238, 0.28)");
      cone.addColorStop(1, "rgba(34, 211, 238, 0)");
      ctx.fillStyle = cone;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.arc(x, y, R + 70, screenHeading - 0.5, screenHeading + 0.5);
      ctx.closePath();
      ctx.fill();
    }
    const tip = R + 8, half = 0.42;
    ctx.beginPath();
    ctx.moveTo(x + Math.cos(screenHeading) * tip, y + Math.sin(screenHeading) * tip);
    ctx.lineTo(x + Math.cos(screenHeading - half) * (R + 1), y + Math.sin(screenHeading - half) * (R + 1));
    ctx.lineTo(x + Math.cos(screenHeading + half) * (R + 1), y + Math.sin(screenHeading + half) * (R + 1));
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  if (focused && !s.reduced) {
    const k = (s.pulse % 1.6) / 1.6; // a slow pulse, 1.6 s per beat
    ctx.globalAlpha = fade * (1 - k) * 0.7;
    ctx.beginPath();
    ctx.arc(x, y, R + 3 + k * 14, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.globalAlpha = fade;
  }
  // a fresh sighting flashes briefly
  if (p.age < 0.5 && !s.reduced) {
    ctx.globalAlpha = (1 - p.age / 0.5) * 0.8;
    ctx.beginPath();
    ctx.arc(x, y, R + 2 + p.age * 20, 0, Math.PI * 2);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.globalAlpha = fade;
  }

  // body: ally = round avatar, enemy = diamond (shape tells the teams apart without colour)
  ctx.beginPath();
  if (ally) ctx.arc(x, y, R, 0, Math.PI * 2);
  else {
    const d = R * 1.18;
    ctx.moveTo(x, y - d); ctx.lineTo(x + d, y); ctx.lineTo(x, y + d); ctx.lineTo(x - d, y);
    ctx.closePath();
  }
  ctx.fillStyle = INK;
  ctx.fill();
  ctx.lineWidth = focused ? 3 : 2.2;
  ctx.strokeStyle = color;
  if (p.age > STALE_S) ctx.setLineDash([3, 3]);
  ctx.stroke();
  ctx.setLineDash([]);
  if (selected || hovered) {
    ctx.beginPath();
    ctx.arc(x, y, R + (ally ? 4 : 6), 0, Math.PI * 2);
    ctx.strokeStyle = selected ? "#fff" : "rgba(255,255,255,0.5)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  ctx.font = `700 ${Math.round(R * 0.95)}px ${DISPLAY_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = TEXT;
  ctx.fillText(initials(p.track.name), x, y + 1);

  // name tag: for the followed / selected player, or when zoomed in enough to have room
  if (focused || selected || hovered || s.cam.zoom >= 2) {
    pill(ctx, x, y + R + 13, p.track.name, color);
  }
  ctx.restore();
}

function deadMark(ctx: CanvasRenderingContext2D, x: number, y: number, color: string, label: string) {
  ctx.save();
  ctx.globalAlpha = 0.6;
  ctx.beginPath();
  ctx.arc(x, y, 8, 0, Math.PI * 2);
  ctx.fillStyle = INK;
  ctx.fill();
  ctx.strokeStyle = DEAD;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x - 4, y - 4); ctx.lineTo(x + 4, y + 4);
  ctx.moveTo(x + 4, y - 4); ctx.lineTo(x - 4, y + 4);
  ctx.stroke();
  if (label) {
    ctx.font = `600 10px ${DISPLAY_FONT}`;
    ctx.textAlign = "center";
    ctx.fillStyle = DEAD;
    ctx.fillText(label, x, y + 18);
  }
  ctx.restore();
}

function group(ctx: CanvasRenderingContext2D, x: number, y: number, R: number, n: number, color: string) {
  // two offset rings behind suggest a stack; the count sits on top
  for (const off of [6, 3]) {
    ctx.beginPath();
    ctx.arc(x + off, y - off, R, 0, Math.PI * 2);
    ctx.fillStyle = INK;
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  ctx.beginPath();
  ctx.arc(x, y, R + 1, 0, Math.PI * 2);
  ctx.fillStyle = INK;
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.font = `800 ${Math.round(R)}px ${DISPLAY_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = TEXT;
  ctx.fillText(`×${n}`, x, y + 1);
}

function badge(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, text: string, color: string, selected: boolean) {
  // hexagon: the objective shape, distinct from player circles and enemy diamonds
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i - Math.PI / 2;
    const px = x + Math.cos(a) * r, py = y + Math.sin(a) * r;
    if (i) ctx.lineTo(px, py); else ctx.moveTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = INK;
  ctx.fill();
  ctx.strokeStyle = selected ? "#fff" : color;
  ctx.lineWidth = selected ? 2.5 : 1.8;
  ctx.stroke();
  ctx.font = `800 14px ${DISPLAY_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.fillText(text, x, y + 1);
}

function pin(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, selected: boolean) {
  // map pin: the point is the exact spot, the head holds the number
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.bezierCurveTo(x - 4, y - 7, x - 10, y - 10, x - 10, y - 16);
  ctx.arc(x, y - 16, 10, Math.PI, 0);
  ctx.bezierCurveTo(x + 10, y - 10, x + 4, y - 7, x, y);
  ctx.closePath();
  ctx.fillStyle = INK;
  ctx.fill();
  ctx.strokeStyle = selected ? "#fff" : WAYPOINT;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.font = `800 12px ${DISPLAY_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = WAYPOINT;
  ctx.fillText(text, x, y - 15);
}

function pill(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, color: string) {
  ctx.font = `600 11px ${DISPLAY_FONT}`;
  const w = ctx.measureText(text).width + 10, h = 15;
  ctx.beginPath();
  ctx.roundRect(x - w / 2, y - h / 2, w, h, 3);
  ctx.fillStyle = "rgba(8, 13, 19, 0.82)";
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.globalAlpha *= 0.6;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.globalAlpha /= 0.6;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = TEXT;
  ctx.fillText(text, x, y + 0.5);
}
