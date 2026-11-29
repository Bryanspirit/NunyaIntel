// Radar intel: turn a round's events into "last known position" tracks for every player we see.
//
// The data has no continuous player positions, only positions *at events*:
//   kill   our player (killer) stood at the source point and faced the victim; the enemy victim
//          fell at the target point
//   death  the enemy killer stood at the source and faced our player, who fell at the target
//   util   our player stood at the cast point; precise casts also say where they aimed
// So each player becomes a list of sightings. Between sightings we show where they were *last
// seen*, fading as that information gets older, exactly as a real radar shows a contact going
// stale. The short glide from one sighting to the next is a visual transition, not a tracked path.

import type { Callout, MapInfo, ReplayEvent, ReplayKind } from "../../api";

export type Team = "ally" | "enemy";

export interface Sighting {
  t: number;
  u: number;
  v: number;
  /** facing on the minimap in radians (0 = right, pi/2 = down), when the event tells us */
  heading: number | null;
  /** what they were doing, e.g. "killed Bob (Vandal)" or "cast Smoke" */
  what: string;
  kind: ReplayKind;
}

export interface Track {
  name: string;
  team: Team;
  sightings: Sighting[]; // sorted by time
  diedAt: number | null;
  killedBy: string | null;
  kills: number[]; // times of this player's kills
}

/** "Alice → Bob (Vandal)" -> killer, victim, weapon */
export function parseKill(label: string): { killer: string; victim: string; weapon: string | null } {
  const [killer, rest = "?"] = label.split(" → ");
  const m = /^(.*?)(?: \((.*)\))?$/.exec(rest);
  return { killer, victim: m?.[1] ?? rest, weapon: m?.[2] ?? null };
}

/** "Alice: Smoke" -> player, ability */
export function parseUtil(label: string): { player: string; ability: string } {
  const i = label.indexOf(": ");
  return i < 0 ? { player: label, ability: "?" } : { player: label.slice(0, i), ability: label.slice(i + 2) };
}

/** Every player seen in one round, ours ("ally") and theirs ("enemy"), with their sightings. */
export function buildTracks(events: ReplayEvent[], round: number): Track[] {
  const tracks = new Map<string, Track>();
  const get = (name: string, team: Team) => {
    const key = `${team}|${name}`;
    let tr = tracks.get(key);
    if (!tr) tracks.set(key, (tr = { name, team, sightings: [], diedAt: null, killedBy: null, kills: [] }));
    return tr;
  };
  for (const e of events) {
    const [r, t, kind, u, v, us, vs, label, aim] = e;
    if (r !== round) continue;
    if (kind === "kill" || kind === "death") {
      const { killer, victim, weapon } = parseKill(label);
      const shooterTeam: Team = kind === "kill" ? "ally" : "enemy";
      const victimTeam: Team = kind === "kill" ? "enemy" : "ally";
      const shooter = get(killer, shooterTeam);
      shooter.kills.push(t);
      if (us !== null && vs !== null) {
        shooter.sightings.push({
          t, u: us, v: vs, heading: Math.atan2(v - vs, u - us), kind,
          what: `killed ${victim}${weapon ? ` (${weapon})` : ""}`,
        });
      }
      const dead = get(victim, victimTeam);
      dead.sightings.push({ t, u, v, heading: null, kind, what: `killed by ${killer}` });
      dead.diedAt = t;
      dead.killedBy = killer;
    } else if (kind === "util") {
      const { player, ability } = parseUtil(label);
      get(player, "ally").sightings.push({ t, u, v, heading: aim ?? null, kind, what: `cast ${ability}` });
    }
  }
  for (const tr of tracks.values()) tr.sightings.sort((a, b) => a.t - b.t);
  // allies first, then by name: a stable roster order
  return [...tracks.values()].sort((a, b) => (a.team === b.team ? a.name.localeCompare(b.name) : a.team === "ally" ? -1 : 1));
}

export interface PlayerState {
  track: Track;
  u: number;
  v: number;
  heading: number | null;
  last: Sighting;
  /** seconds since the last sighting */
  age: number;
  alive: boolean;
  /** 0..1 while gliding from the previous sighting to the newest one */
  glide: number | null;
}

export const GLIDE_S = 0.6; // game seconds a marker takes to glide to a new sighting
const easeOut = (x: number) => 1 - (1 - x) ** 3;

/** Where a player was last seen at time t (null = not seen yet this round). */
export function stateAt(track: Track, t: number): PlayerState | null {
  let i = -1;
  for (let k = 0; k < track.sightings.length && track.sightings[k].t <= t; k++) i = k;
  if (i < 0) return null;
  const last = track.sightings[i];
  let heading: number | null = null;
  for (let k = i; k >= 0 && heading === null; k--) heading = track.sightings[k].heading;
  const age = t - last.t;
  let u = last.u, v = last.v, glide: number | null = null;
  if (i > 0 && age < GLIDE_S) {
    const prev = track.sightings[i - 1];
    glide = easeOut(age / GLIDE_S);
    u = prev.u + (last.u - prev.u) * glide;
    v = prev.v + (last.v - prev.v) * glide;
  }
  return { track, u, v, heading, last, age, alive: track.diedAt === null || t < track.diedAt, glide };
}

/** Initials for an avatar badge: "TenZ" -> "TE", "leaf boy" -> "LB". */
export function initials(name: string): string {
  const words = name.trim().split(/[\s_.-]+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

/** Players alive per team at time t, counted from deaths (each team starts with five). */
export function aliveAt(events: ReplayEvent[], round: number, t: number): { ally: number; enemy: number } {
  let ally = 5, enemy = 5;
  for (const e of events) {
    if (e[1] > t) break;
    if (e[0] !== round) continue;
    if (e[2] === "kill") enemy--;
    else if (e[2] === "death") ally--;
  }
  return { ally: Math.max(0, ally), enemy: Math.max(0, enemy) };
}

// ---- map knowledge ------------------------------------------------------------------------

export interface Site {
  letter: string;
  u: number;
  v: number;
}

/** Bomb sites: the callouts named "Site" (A, B, C). */
export const sitesOf = (map: MapInfo): Site[] =>
  map.callouts.filter((c) => c.region === "Site").map((c) => ({ letter: c.super_region, u: c.u, v: c.v }));

export const calloutName = (c: Callout) => `${c.super_region} ${c.region}`.trim();

/** The callout nearest a minimap point, e.g. "A Main". */
export function nearestCallout(map: MapInfo, u: number, v: number): string {
  let best = "", bestD = Infinity;
  for (const c of map.callouts) {
    const d = (c.u - u) ** 2 + (c.v - v) ** 2;
    if (d < bestD) { bestD = d; best = calloutName(c); }
  }
  return best;
}

/**
 * Metres per minimap unit, measured from the callouts (which carry both game and minimap
 * positions; game units are centimetres). Median over callout pairs, so one odd callout can't
 * skew it. Null when the map has too few callouts to measure.
 */
export function metresPerUv(map: MapInfo): number | null {
  const cs = map.callouts;
  const ratios: number[] = [];
  for (let i = 0; i < cs.length; i++)
    for (let j = i + 1; j < cs.length; j++) {
      const duv = Math.hypot(cs[i].u - cs[j].u, cs[i].v - cs[j].v);
      if (duv > 0.05) ratios.push(Math.hypot(cs[i].x - cs[j].x, cs[i].y - cs[j].y) / 100 / duv);
    }
  if (ratios.length < 3) return null;
  ratios.sort((a, b) => a - b);
  return ratios[Math.floor(ratios.length / 2)];
}

// ---- clustering -----------------------------------------------------------------------------

export interface Cluster<T> {
  x: number;
  y: number;
  items: T[];
}

/**
 * Group items whose screen positions are within `radius` px (greedy, grid-bucketed: O(n)).
 * Run on *screen* positions, so zooming in splits a cluster apart and zooming out merges it.
 */
export function cluster<T>(items: T[], pos: (item: T) => [number, number], radius: number): Cluster<T>[] {
  const out: Cluster<T>[] = [];
  const grid = new Map<string, Cluster<T>[]>();
  const r2 = radius * radius;
  for (const item of items) {
    const [x, y] = pos(item);
    const gx = Math.floor(x / radius), gy = Math.floor(y / radius);
    let hit: Cluster<T> | null = null;
    for (let dx = -1; dx <= 1 && !hit; dx++)
      for (let dy = -1; dy <= 1 && !hit; dy++)
        for (const c of grid.get(`${gx + dx},${gy + dy}`) ?? [])
          if ((c.x - x) ** 2 + (c.y - y) ** 2 <= r2) { hit = c; break; }
    if (hit) {
      // keep the centre at the members' average, so the badge sits in the middle of the group
      const n = hit.items.push(item);
      hit.x += (x - hit.x) / n;
      hit.y += (y - hit.y) / n;
    } else {
      const c = { x, y, items: [item] };
      out.push(c);
      const key = `${gx},${gy}`;
      grid.set(key, [...(grid.get(key) ?? []), c]);
    }
  }
  return out;
}
