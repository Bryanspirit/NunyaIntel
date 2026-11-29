// <RadarStage>: the interactive tactical radar used by the Replay tab's 2D view.
//
// What it adds on top of the old flat canvas:
//   camera     zoom (buttons, Ctrl/pinch + wheel, double-click, keys), drag to pan, rotate,
//              reset, north-up or heading-up (the map turns so the followed player faces up)
//   intel      in a single round, every player's *last known position* (from events), with
//              facing, freshness, alive/dead, and enemies seen as threats; overlapping contacts
//              merge into a group badge
//   markers    bomb sites (hexagons), callout labels that never overlap, your own waypoints
//              (numbered pins with a route length in metres), event clusters with a kind ring
//   select     click anything for a context card; click a group or cluster to zoom into it
//   settings   layer toggles, square or circular radar, three sizes (remembered per browser)
//
// Drawing lives in draw.ts (pure: scene in, pixels + click targets out); the camera maths in
// camera.ts; turning events into player tracks in intel.ts. This file is the glue: state,
// input and the HUD around the canvas.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { MapInfo, ReplayEvent, ReplayKind } from "../../api";
import {
  angleDelta, clampCenter, clampZoom, ease, HOME, panBy, unproject, zoomAt,
  type Camera, type Viewport,
} from "./camera";
import {
  ALLY, drawRadar, ENEMY, trackKey, WAYPOINT,
  type Area, type Display, type Hit, type Mode, type Target, type Waypoint,
} from "./draw";
import { aliveAt, buildTracks, initials, metresPerUv, nearestCallout, sitesOf, stateAt } from "./intel";

export type RadarSize = "s" | "m" | "l";

interface Props {
  map: MapInfo;
  /** events to draw (already filtered by round, layer and area), sorted by time */
  events: ReplayEvent[];
  /** every event of the replay, unfiltered: player tracks don't depend on the layer toggles */
  allEvents: ReplayEvent[];
  round: number | "all";
  t: number;
  mode: Mode;
  colors: Record<ReplayKind, string>;
  labels: Record<ReplayKind, string>;
  reduced: boolean;
  area: Area | null;
  onArea: (a: Area | null) => void;
  selecting: boolean;
  onSelectingDone: () => void;
  describeRound: (i: number) => string;
  fmtTime: (t: number) => string;
  size: RadarSize;
  onSize: (s: RadarSize) => void;
  /** drawn over the radar's top-left corner (the round clock) */
  overlay?: ReactNode;
}

const DEFAULT_DISPLAY: Display = { players: true, threats: true, objectives: true, callouts: false, waypoints: true };
const DISPLAY_LABELS: Record<keyof Display, string> = {
  players: "Players", threats: "Threats", objectives: "Objectives", callouts: "Callouts", waypoints: "Waypoints",
};
const ROT_STEP = Math.PI / 12; // 15°
const MAX_WAYPOINTS = 9;

// per-browser preferences: survive reloads, but the page works the same without them
function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? { ...fallback, ...JSON.parse(raw) } : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private window: fine */ }
}

export function RadarStage(props: Props) {
  const { map, events, allEvents, round, t, mode, colors, labels, reduced, area, onArea, selecting, size } = props;
  const many = round === "all";

  // ---- preferences ----
  const [display, setDisplay] = useState<Display>(() => load("nunyaintel.radar.display", DEFAULT_DISPLAY));
  const [circle, setCircle] = useState<boolean>(() => load("nunyaintel.radar.shape", { circle: false }).circle);
  useEffect(() => save("nunyaintel.radar.display", display), [display]);
  useEffect(() => save("nunyaintel.radar.shape", { circle }), [circle]);

  // ---- waypoints, per map ----
  const wpKey = `nunyaintel.radar.waypoints.${map.name}`;
  const [waypoints, setWaypoints] = useState<Waypoint[]>(() => load(wpKey, { list: [] as Waypoint[] }).list);
  useEffect(() => save(wpKey, { list: waypoints }), [wpKey, waypoints]);
  const [placing, setPlacing] = useState(false);

  // ---- selection, hover, follow ----
  const [selected, setSelected] = useState<Target | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number; target: Target } | null>(null);
  const [follow, setFollow] = useState<string | null>(null);
  const [headingUp, setHeadingUp] = useState(false);
  const [wheelHint, setWheelHint] = useState(false);
  useEffect(() => { setSelected(null); setFollow(null); setHeadingUp(false); }, [round]);

  // ---- intel: player tracks for a single round ----
  const tracks = useMemo(() => (many ? [] : buildTracks(allEvents, round)), [allEvents, round, many]);
  const players = useMemo(
    () => tracks.map((tr) => stateAt(tr, t)).filter((p): p is NonNullable<typeof p> => p !== null),
    [tracks, t],
  );
  const alive = useMemo(() => (many ? null : aliveAt(allEvents, round, t)), [allEvents, round, t, many]);
  const sites = useMemo(() => sitesOf(map), [map]);
  const mPerUv = useMemo(() => metresPerUv(map), [map]);

  // ---- camera: `target` is where we're going, `cam` where we are (eased every frame) ----
  const target = useRef<Camera>(HOME);
  const cam = useRef<Camera>(HOME);
  const camDone = useRef(true);
  const [view, setView] = useState<Camera>(HOME); // for HUD readouts only
  const setTarget = useCallback((c: Camera, instant = false) => {
    const next = clampCenter({ ...c, zoom: clampZoom(c.zoom) });
    target.current = next;
    if (instant) cam.current = next;
    camDone.current = false;
    setView(next);
  }, []);

  // follow: keep the followed player centred, turned to face up in heading-up mode
  const followed = players.find((p) => trackKey(p) === follow) ?? null;
  useEffect(() => {
    if (!followed) return;
    const cur = target.current;
    const rot = headingUp && followed.heading !== null ? followed.heading + Math.PI / 2 : cur.rot;
    if (Math.abs(cur.cu - followed.u) < 1e-5 && Math.abs(cur.cv - followed.v) < 1e-5 && Math.abs(angleDelta(cur.rot, rot)) < 1e-4) return;
    setTarget({ ...cur, cu: followed.u, cv: followed.v, rot, zoom: Math.max(cur.zoom, 2.2) });
  }, [followed?.u, followed?.v, followed?.heading, headingUp, followed, setTarget]);

  // ---- canvas, image, render loop ----
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const vp = useRef<Viewport>({ w: 1, h: 1 });
  const [vpSize, setVpSize] = useState(1); // the radar's shorter side in px, for the scale bar
  const hits = useRef<Hit[]>([]);
  const dirty = useRef(true);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  useEffect(() => {
    if (!map.minimap_url) return;
    const im = new Image();
    im.onload = () => { setImg(im); dirty.current = true; };
    im.src = map.minimap_url;
  }, [map.minimap_url]);

  // everything the painter needs, refreshed every render; the loop reads the latest copy
  const scene = { map, sites, events, colors, t, mode, many, reduced, area, display, players, focus: follow,
    selected, hovered: hover?.target ?? null, waypoints, metresPerUv: mPerUv, img, circle };
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  useEffect(() => { dirty.current = true; });

  useEffect(() => {
    const canvas = canvasRef.current!;
    const ro = new ResizeObserver(() => {
      const r = canvas.getBoundingClientRect();
      vp.current = { w: Math.max(1, r.width), h: Math.max(1, r.height) };
      setVpSize(Math.min(vp.current.w, vp.current.h));
      const dpr = window.devicePixelRatio || 1; // crisp on high-DPI screens
      canvas.width = Math.round(r.width * dpr);
      canvas.height = Math.round(r.height * dpr);
      dirty.current = true;
    });
    ro.observe(canvas);
    let last = performance.now();
    let frame = requestAnimationFrame(function loop(now) {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      let moved = false;
      if (!camDone.current) {
        const [next, done] = reducedRef.current ? [target.current, true] : ease(cam.current, target.current, dt);
        cam.current = next;
        camDone.current = done;
        moved = true;
      }
      const s = sceneRef.current;
      const pulsing = s.focus !== null && !s.reduced; // the followed player's halo is animated
      if (moved || dirty.current || pulsing) {
        dirty.current = false;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          hits.current = drawRadar(ctx, {
            ...s, vp: vp.current, dpr: window.devicePixelRatio || 1, cam: cam.current, pulse: now / 1000,
          });
        }
      }
      frame = requestAnimationFrame(loop);
    });
    return () => { cancelAnimationFrame(frame); ro.disconnect(); };
  }, []);
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;

  // ---- hit testing: the nearest target under the pointer; markers beat event marks ----
  const hitAt = (x: number, y: number): Target | null => {
    let best: Target | null = null, bestScore = Infinity;
    for (const h of hits.current) {
      const d = Math.hypot(h.x - x, h.y - y);
      if (d > h.r) continue;
      const score = d - (h.target.type === "event" ? 0 : 100);
      if (score < bestScore) { bestScore = score; best = h.target; }
    }
    return best;
  };
  const local = (ev: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return [ev.clientX - r.left, ev.clientY - r.top] as const;
  };
  const uvAt = (x: number, y: number) => {
    const [u, v] = unproject(cam.current, vp.current, x, y);
    return { u: Math.min(1, Math.max(0, u)), v: Math.min(1, Math.max(0, v)) };
  };

  // ---- zoom helpers ----
  const zoomBy = (factor: number, x = vp.current.w / 2, y = vp.current.h / 2) => {
    // following: zoom about the followed player (the centre), so they stay put
    if (follow) setTarget({ ...target.current, zoom: target.current.zoom * factor });
    else setTarget(zoomAt(target.current, vp.current, factor, x, y));
  };
  const rotateBy = (d: number) => { setHeadingUp(false); setTarget({ ...target.current, rot: target.current.rot + d }); };
  const resetView = () => { setFollow(null); setHeadingUp(false); setTarget(HOME); };
  const zoomTo = (u: number, v: number, factor = 2.2) =>
    setTarget({ ...target.current, cu: u, cv: v, zoom: Math.max(target.current.zoom * factor, 2) });

  // wheel: zooms with Ctrl/⌘ (and trackpad pinch, which arrives as Ctrl+wheel) or once the radar
  // has focus, so scrolling the page past the radar never gets hijacked
  useEffect(() => {
    const canvas = canvasRef.current!;
    let hintTimer = 0;
    const onWheel = (ev: WheelEvent) => {
      if (!(ev.ctrlKey || ev.metaKey || document.activeElement === canvas)) {
        setWheelHint(true);
        window.clearTimeout(hintTimer);
        hintTimer = window.setTimeout(() => setWheelHint(false), 1400);
        return;
      }
      ev.preventDefault();
      const [x, y] = local(ev);
      zoomRef.current(Math.exp(-ev.deltaY * (ev.deltaMode === 1 ? 0.05 : 0.0022)), x, y);
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => { canvas.removeEventListener("wheel", onWheel); window.clearTimeout(hintTimer); };
  }, []);
  const zoomRef = useRef(zoomBy);
  zoomRef.current = zoomBy;

  // ---- pointer: drag = pan (or area box), click = select / place waypoint ----
  const drag = useRef<{ x: number; y: number; cam: Camera; moved: boolean; from: { u: number; v: number } } | null>(null);
  const onPointerDown = (ev: React.PointerEvent<HTMLCanvasElement>) => {
    if (ev.button !== 0) return;
    ev.currentTarget.focus({ preventScroll: true });
    ev.currentTarget.setPointerCapture(ev.pointerId);
    const [x, y] = local(ev);
    drag.current = { x, y, cam: target.current, moved: false, from: uvAt(x, y) };
    if (selecting) onArea(null);
  };
  const onPointerMove = (ev: React.PointerEvent<HTMLCanvasElement>) => {
    const [x, y] = local(ev);
    const d = drag.current;
    if (d) {
      if (!d.moved && Math.hypot(x - d.x, y - d.y) < 4) return; // a click, not a drag (yet)
      d.moved = true;
      setHover(null);
      if (selecting) onArea(boxFrom(d.from, uvAt(x, y)));
      else {
        setFollow(null); // grabbing the map takes over from follow
        setTarget(panBy(d.cam, vp.current, x - d.x, y - d.y), true);
      }
      return;
    }
    const hit = hitAt(x, y);
    setHover(hit ? { x, y, target: hit } : null);
  };
  const onPointerUp = (ev: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const [x, y] = local(ev);
    if (selecting) {
      if (d.moved) {
        const box = boxFrom(d.from, uvAt(x, y));
        onArea(box.u2 - box.u1 > 0.01 && box.v2 - box.v1 > 0.01 ? box : null); // ignore a plain click
      }
      props.onSelectingDone();
      return;
    }
    if (d.moved) return;
    const hit = hitAt(x, y);
    if (placing && (!hit || hit.type !== "waypoint")) {
      const { u, v } = uvAt(x, y);
      setWaypoints((w) => (w.length >= MAX_WAYPOINTS ? w : [...w, { id: Date.now(), u, v }]));
      return;
    }
    if (!hit) { setSelected(null); return; }
    if (hit.type === "group") zoomTo(hit.u, hit.v);
    if (hit.type === "cluster") zoomTo(hit.u, hit.v, 1.8);
    setSelected(hit);
  };
  const onContextMenu = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    const [x, y] = local(ev);
    const hit = hitAt(x, y);
    if (hit?.type === "waypoint") {
      ev.preventDefault();
      removeWaypoint(hit.id);
    }
  };
  const removeWaypoint = (id: number) => {
    setWaypoints((w) => w.filter((p) => p.id !== id));
    setSelected((s) => (s?.type === "waypoint" && s.id === id ? null : s));
  };
  const onKeyDown = (ev: React.KeyboardEvent<HTMLCanvasElement>) => {
    const k = ev.key;
    if (k === "+" || k === "=") zoomBy(1.4);
    else if (k === "-" || k === "_") zoomBy(1 / 1.4);
    else if (k === "0") resetView();
    else if (k === "q" || k === "Q") rotateBy(-ROT_STEP);
    else if (k === "e" || k === "E") rotateBy(ROT_STEP);
    else if (k === "Escape") { setSelected(null); setPlacing(false); }
    else return;
    ev.preventDefault();
  };

  const startFollow = (key: string) => {
    setFollow(key);
    setSelected({ type: "player", key });
  };
  const toggleHeadingUp = () => {
    if (headingUp) { setHeadingUp(false); setTarget({ ...target.current, rot: 0 }); return; }
    // heading-up needs someone to follow: the selected player, else our first player alive
    const firstAlly = players.find((p) => p.track.team === "ally" && p.alive);
    const key = follow ?? (selected?.type === "player" ? selected.key : null) ?? (firstAlly ? trackKey(firstAlly) : null);
    if (!key) return;
    setFollow(key);
    setHeadingUp(true);
  };

  const scaleBar = useMemo(() => {
    if (!mPerUv) return null;
    const pxPerM = (vpSize * view.zoom) / mPerUv;
    // the first "round" length that is at least 50 px long
    const m = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500].find((v) => v * pxPerM >= 50) ?? 500;
    return { m, px: m * pxPerM };
  }, [mPerUv, view.zoom, vpSize]);

  const deg = Math.round((((view.rot * 180) / Math.PI) % 360 + 360) % 360);
  const summary = many
    ? `Radar: ${map.name}, all rounds overlaid, ${props.fmtTime(t)}. Zoom ${view.zoom.toFixed(1)}×.`
    : `Radar: ${map.name}, ${props.fmtTime(t)}. ${alive?.ally ?? "?"} of our players and ${alive?.enemy ?? "?"} enemies alive. ` +
      `${players.filter((p) => p.track.team === "ally" && p.alive).length} of ours seen so far. Zoom ${view.zoom.toFixed(1)}×, ${headingUp ? "heading up" : `rotated ${deg}°`}.`;

  return (
    <>
      <div className={`minimap-frame radar ${circle ? "radar-circle" : ""}`}>
        <canvas
          ref={canvasRef}
          className={`replay-canvas radar-canvas ${selecting || placing ? "selecting" : ""} ${hover ? "pointing" : ""}`}
          tabIndex={0}
          role="img"
          aria-label={summary}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => { drag.current = null; }}
          onPointerLeave={() => setHover(null)}
          onDoubleClick={(ev) => { const [x, y] = local(ev); zoomBy(2, x, y); }}
          onContextMenu={onContextMenu}
          onKeyDown={onKeyDown}
        />
        {props.overlay}

        {alive && (
          <div className="radar-alive" aria-hidden="true">
            <b style={{ color: ALLY }}>{alive.ally}</b>
            <span>v</span>
            <b style={{ color: ENEMY }}>{alive.enemy}</b>
          </div>
        )}

        <div className="radar-hud" role="toolbar" aria-label="Radar view controls">
          <button onClick={() => zoomBy(1.4)} aria-label="Zoom in" title="Zoom in (+)">＋</button>
          <span className="radar-zoom" aria-live="polite">{view.zoom.toFixed(1)}×</span>
          <button onClick={() => zoomBy(1 / 1.4)} aria-label="Zoom out" title="Zoom out (−)">－</button>
          <hr />
          <button onClick={() => rotateBy(-ROT_STEP)} aria-label="Rotate left" title="Rotate left (Q)">⟲</button>
          <button onClick={() => rotateBy(ROT_STEP)} aria-label="Rotate right" title="Rotate right (E)">⟳</button>
          <button className="radar-compass" onClick={() => { setHeadingUp(false); setTarget({ ...target.current, rot: 0 }); }}
            aria-label={`North up (now ${deg}°)`} title="North up">
            <span style={{ transform: `rotate(${-view.rot}rad)` }}>N</span>
          </button>
          <button className={headingUp ? "on" : ""} onClick={toggleHeadingUp} disabled={many} aria-pressed={headingUp}
            aria-label="Heading up: follow a player and turn the map so they face up"
            title={many ? "Pick a single round to follow a player" : "Heading up: follow a player, map turns with them"}>
            ⇧
          </button>
          <hr />
          <button onClick={resetView} aria-label="Reset view" title="Reset view (0)">⌖</button>
        </div>

        {wheelHint && <div className="radar-hint">Click the radar or hold Ctrl to zoom with the wheel</div>}
        {placing && <div className="radar-hint top">Click the map to drop waypoint {waypoints.length + 1} · right-click a pin to remove</div>}

        {scaleBar && (
          <div className="radar-scale" aria-hidden="true">
            <i style={{ width: scaleBar.px }} />
            {scaleBar.m} m
          </div>
        )}

        {hover && !selected && (
          <div className="replay-tip" style={{ left: hover.x + 14, top: hover.y + 10 }}>
            <TargetText target={hover.target} {...props} players={players} waypoints={waypoints} sites={sites} short />
          </div>
        )}

        {selected && (
          <div className="radar-card" role="dialog" aria-label="Selected marker">
            <button className="radar-card-close" onClick={() => setSelected(null)} aria-label="Close">✕</button>
            <TargetText target={selected} {...props} players={players} waypoints={waypoints} sites={sites} />
            <div className="radar-card-actions">
              {selected.type === "player" && (
                follow === selected.key
                  ? <button className="chip active" onClick={() => { setFollow(null); setHeadingUp(false); }}>◎ Following</button>
                  : <button className="chip" onClick={() => startFollow(selected.key)}>◎ Follow</button>
              )}
              {selected.type === "group" && selected.keys.map((k) => (
                <button key={k} className="chip" onClick={() => setSelected({ type: "player", key: k })}>{k.split("|")[1]}</button>
              ))}
              {selected.type === "waypoint" && (
                <button className="chip" onClick={() => removeWaypoint(selected.id)}>✕ Remove</button>
              )}
              {selected.type === "cluster" && (
                <button className="chip" onClick={() => zoomTo(selected.u, selected.v, 1.8)}>⊕ Zoom in</button>
              )}
            </div>
          </div>
        )}
      </div>

      {!many && players.length > 0 && (
        <div className="radar-roster" aria-label="Players seen this round">
          {players.map((p) => {
            const key = trackKey(p);
            return (
              <button key={key} onClick={() => startFollow(key)}
                className={`roster-chip ${p.track.team} ${p.alive ? "" : "dead"} ${follow === key ? "on" : ""}`}
                aria-pressed={follow === key}
                title={`${p.track.name} (${p.track.team === "ally" ? "ours" : "enemy"}): ${p.alive ? `last seen ${p.age.toFixed(0)} s ago` : "dead"}. Click to follow.`}>
                <span className="roster-avatar">{initials(p.track.name)}</span>
                {p.track.name}
              </button>
            );
          })}
        </div>
      )}

      <div className="radar-settings">
        <div className="layers radar-layers" role="group" aria-label="Radar layers">
          {(Object.keys(DISPLAY_LABELS) as (keyof Display)[]).map((k) => (
            <label key={k}>
              <input type="checkbox" checked={display[k]} onChange={(e) => setDisplay({ ...display, [k]: e.target.checked })} />
              {DISPLAY_LABELS[k]}
            </label>
          ))}
        </div>
        <div className="radar-settings-row">
          <div className="seg" role="group" aria-label="Radar shape">
            <button className={!circle ? "on" : ""} onClick={() => setCircle(false)} aria-pressed={!circle}>▢ Square</button>
            <button className={circle ? "on" : ""} onClick={() => setCircle(true)} aria-pressed={circle}>◯ Radar</button>
          </div>
          <div className="seg" role="group" aria-label="Radar size">
            {(["s", "m", "l"] as RadarSize[]).map((s) => (
              <button key={s} className={size === s ? "on" : ""} onClick={() => props.onSize(s)} aria-pressed={size === s}
                aria-label={{ s: "Small radar", m: "Medium radar", l: "Large radar" }[s]}>{s.toUpperCase()}</button>
            ))}
          </div>
          <button className={placing ? "chip active" : "chip"} onClick={() => setPlacing(!placing)} aria-pressed={placing}
            style={{ color: placing ? WAYPOINT : undefined, borderColor: placing ? WAYPOINT : undefined }}>
            ⌖ {placing ? "Placing waypoints…" : "Place waypoints"}
          </button>
          {waypoints.length > 0 && (
            <button className="chip" onClick={() => { setWaypoints([]); setSelected(null); }}>✕ Clear {waypoints.length}</button>
          )}
        </div>
        <p className="note radar-legend">
          <span style={{ color: ALLY }}>● ours</span> <span style={{ color: ENEMY }}>◆ enemy seen</span>{" "}
          <span>⬡ site</span> <span style={{ color: WAYPOINT }}>⌖ your waypoints</span> · dashed ring = older than 5 s ·
          drag to pan, double-click or Ctrl + wheel to zoom, Q / E to rotate, 0 to reset.
          {!many && " Player markers are last known positions from events (a shot, a cast, a death); the short glide between sightings is a visual transition, not a tracked path."}
          {" "}{labels.kill} and {labels.death.toLowerCase()} count where the victim fell.
        </p>
      </div>
    </>
  );
}

function boxFrom(a: { u: number; v: number }, b: { u: number; v: number }): Area {
  return { u1: Math.min(a.u, b.u), v1: Math.min(a.v, b.v), u2: Math.max(a.u, b.u), v2: Math.max(a.v, b.v) };
}

/** The words for a marker: a hover tip (short) or the selection card (full). */
function TargetText({ target, short, ...p }: Props & {
  target: Target; short?: boolean;
  players: ReturnType<typeof stateAt>[]; waypoints: Waypoint[]; sites: ReturnType<typeof sitesOf>;
}) {
  const { colors, labels, fmtTime, map, t } = p;
  switch (target.type) {
    case "event": {
      const e = target.e;
      return (
        <>
          <b style={{ color: colors[e[2]] }}>{labels[e[2]].replace(/s$/, "")}</b> at {fmtTime(e[1])}
          <div>{e[7]}</div>
          <div className="muted">near {nearestCallout(map, e[3], e[4])}</div>
          {p.round === "all" && <div className="muted">{p.describeRound(e[0])}</div>}
        </>
      );
    }
    case "player": {
      const s = p.players.find((x) => x && trackKey(x) === target.key);
      if (!s) return <b>{target.key.split("|")[1]}</b>;
      const ally = s.track.team === "ally";
      const kills = s.track.kills.filter((k) => k <= t).length;
      return (
        <>
          <div className="radar-card-title">
            <span className="roster-avatar" style={{ borderColor: ally ? ALLY : ENEMY }}>{initials(s.track.name)}</span>
            <b>{s.track.name}</b>
            <span className="muted">{ally ? "ours" : "enemy"}</span>
          </div>
          {s.alive
            ? <div>Last seen <b>{s.age < 1 ? "just now" : `${s.age.toFixed(0)} s ago`}</b> near {nearestCallout(map, s.last.u, s.last.v)}</div>
            : <div className="bad-text">Dead at {fmtTime(s.track.diedAt!)} · killed by {s.track.killedBy}</div>}
          <div className="muted">{s.last.what} ({fmtTime(s.last.t)})</div>
          {!short && <div>{kills} kill{kills === 1 ? "" : "s"} so far · {s.track.sightings.filter((x) => x.t <= t).length} sightings
            {s.heading === null && " · facing unknown"}</div>}
        </>
      );
    }
    case "group":
      return <><b>{target.keys.length} players stacked</b><div className="muted">near {nearestCallout(map, target.u, target.v)} · click a name</div></>;
    case "cluster": {
      const c: Partial<Record<ReplayKind, number>> = {};
      for (const e of target.events) c[e[2]] = (c[e[2]] ?? 0) + 1;
      const fights = (c.kill ?? 0) + (c.death ?? 0);
      return (
        <>
          <b>{target.events.length} events</b> near {nearestCallout(map, target.u, target.v)}
          <div className="radar-counts">
            {(Object.keys(c) as ReplayKind[]).map((k) => <span key={k} style={{ color: colors[k] }}><b>{c[k]}</b> {labels[k]}</span>)}
          </div>
          {fights > 0 && <div>{Math.round(((c.kill ?? 0) / fights) * 100)}% of {fights} fights won here
            {fights < 30 && <span className="muted"> (small sample)</span>}</div>}
        </>
      );
    }
    case "site": {
      const site = p.sites.find((s) => s.letter === target.letter);
      if (!site) return null;
      let plants = 0, kills = 0, deaths = 0;
      for (const e of p.events) {
        if (e[1] > t) break;
        const near = (e[3] - site.u) ** 2 + (e[4] - site.v) ** 2 < 0.08 ** 2;
        if (!near) continue;
        if (e[2] === "plant") plants++;
        else if (e[2] === "kill") kills++;
        else if (e[2] === "death") deaths++;
      }
      return (
        <>
          <b>{site.letter} Site</b>
          <div>{plants} plant{plants === 1 ? "" : "s"} · {kills}–{deaths} fights nearby (kills–deaths)</div>
          <div className="muted">{p.round === "all" ? "all chosen rounds" : "this round"}, up to {fmtTime(t)}, shown layers only</div>
        </>
      );
    }
    case "waypoint": {
      const i = p.waypoints.findIndex((w) => w.id === target.id);
      const w = p.waypoints[i];
      if (!w) return null;
      const m = metresPerUv(map);
      const prev = p.waypoints[i - 1];
      return (
        <>
          <b style={{ color: WAYPOINT }}>Waypoint {i + 1}</b> near {nearestCallout(map, w.u, w.v)}
          {prev && m && <div>{Math.round(Math.hypot(w.u - prev.u, w.v - prev.v) * m)} m from waypoint {i} (straight line)</div>}
          {!short && <div className="muted">Saved in this browser for {map.name}. Right-click a pin to remove it.</div>}
        </>
      );
    }
  }
}
