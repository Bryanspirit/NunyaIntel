"""Round replay data: every event of a team's rounds on one map, timed from the buy-phase end.

We only know where a player is when something happens (a cast, a shot, a death), so a replay
shows *events*, not moving players:

  kill    the team killed an enemy: target = victim's position, source = killer's position
  death   a team member died:        target = victim's position, source = killer's position
  util    the team cast an ability:  target = where the caster stood (supplement when precise)
  plant   a spike plant (by the team or against it)
  defuse  a spike defuse

Events are sent compactly as arrays, since a map can have ~7,000 of them:
  [round_index, t_seconds, kind, u, v, u_source, v_source, label]
with u, v already converted to minimap coordinates (0..1).

A util event with a precise cast also carries a 9th element: the caster's aim heading on the
minimap, in radians (atan2 of the minimap direction: 0 = right, pi/2 = down). The radar uses it
to point a player's marker the way they were looking. Older clients simply ignore it.
"""

from __future__ import annotations

import math
import sqlite3

from nunyaintel.maps import MapInfo
from nunyaintel.scouting.team_rounds import load_team_rounds

T_MIN, T_MAX = -45.0, 140.0  # buy phase (setup) through the longest rounds


def replay(
    con: sqlite3.Connection,
    team_id: str,
    map_info: MapInfo,
    side: str | None = None,
    since: str | None = None,
) -> dict:
    rounds = [
        r
        for r in load_team_rounds(con, team_id, map_name=map_info.name, since=since)
        if side is None or r.side == side
    ]
    index = {(r.series_id, r.game_id, r.round_num): i for i, r in enumerate(rounds)}
    if not rounds:
        return {"rounds": [], "events": [], "t_min": T_MIN, "t_max": T_MAX}
    series = sorted({r.series_id for r in rounds})
    games = sorted({r.game_id for r in rounds})
    where = (
        f"x.series_id IN ({', '.join('?' * len(series))}) "
        f"AND x.game_id IN ({', '.join('?' * len(games))})"
    )
    params = [*series, *games]
    names = dict(con.execute("SELECT team_id, name FROM meta_teams").fetchall())
    players = dict(con.execute("SELECT player_id, name FROM meta_players").fetchall())

    def t_of(at: str, buy_end: str) -> float:
        from datetime import datetime

        f = lambda s: datetime.fromisoformat(s)  # noqa: E731
        return (f(at) - f(buy_end)).total_seconds()

    def uv(x, y):
        if x is None or y is None:
            return None, None
        u, v = map_info.to_minimap(x, y)
        return round(u, 4), round(v, 4)

    buy_end = {
        (s, g, n): b
        for s, g, n, b in con.execute(
            f"SELECT series_id, game_id, round_num, buy_ended_at FROM rounds x WHERE {where}",
            params,
        )
    }
    events: list[list] = []

    def heading(xy, view):
        """Aim direction on the minimap: project a point 1 m along the view vector."""
        if view[0] is None or view[1] is None or (view[0] == 0 and view[1] == 0):
            return None
        u0, v0 = map_info.to_minimap(*xy)
        u1, v1 = map_info.to_minimap(xy[0] + view[0] * 100, xy[1] + view[1] * 100)
        return round(math.atan2(v1 - v0, u1 - u0), 2)

    def add(key, at, kind, xy, src, label, aim=None):
        i = index.get(key)
        b = buy_end.get(key)
        if i is None or not b or not at:
            return
        t = t_of(at, b)
        if not T_MIN <= t <= T_MAX:
            return
        u, v = uv(*xy)
        if u is None:
            return
        us, vs = uv(*src) if src else (None, None)
        events.append([i, round(t, 2), kind, u, v, us, vs, label, *([aim] if aim is not None else [])])

    for s, g, n, at, killer, kteam, victim, weapon, kx, ky, vx, vy in con.execute(
        f"""SELECT series_id, game_id, round_num, occurred_at, killer_id, killer_team_id,
                   victim_id, weapon, killer_x, killer_y, victim_x, victim_y
            FROM kills x WHERE {where} AND ? IN (killer_team_id, victim_team_id)""",
        [*params, team_id],
    ):
        kind = "kill" if kteam == team_id else "death"
        label = f"{players.get(killer, killer)} → {players.get(victim, victim)}"
        if weapon:
            label += f" ({weapon})"
        add((s, g, n), at, kind, (vx, vy), (kx, ky), label)

    for s, g, n, at, pid, ability, cx, cy, gx, gy, wx, wy in con.execute(
        f"""SELECT series_id, game_id, round_num, occurred_at, player_id, ability,
                   cast_x, cast_y, grid_x, grid_y, view_x, view_y
            FROM abilities x WHERE {where} AND team_id = ?
              AND COALESCE(slot, '') != 'PASSIVE'""",
        [*params, team_id],
    ):
        precise = cx is not None and cy is not None
        xy = (cx, cy) if precise else (gx, gy)
        aim = heading(xy, (wx, wy)) if precise else None
        add((s, g, n), at, "util", xy, None, f"{players.get(pid, pid)}: {ability}", aim)

    for s, g, n, at, team, action, x, y in con.execute(
        f"""SELECT series_id, game_id, round_num, occurred_at, team_id, action, x, y
            FROM objectives x WHERE {where} AND action IN ('plantBomb', 'defuseBomb')""",
        params,
    ):
        kind = "plant" if action == "plantBomb" else "defuse"
        who = "us" if team == team_id else "them"
        add((s, g, n), at, kind, (x, y), None, f"{names.get(team, team)} ({who})")

    events.sort(key=lambda e: (e[1], e[0]))

    # win-chance line per round: the team's chance to win after every kill and plant
    from nunyaintel import winprob

    m = winprob.model(con)
    wp: dict[int, list[list]] = {}
    for story in winprob.stories(con, f"AND {where}", tuple(params)):
        i = index.get(story.key)
        if i is None or not story.buy_end:
            continue
        ours = rounds[i].side == "attacker"
        flip = (lambda q: q) if ours else (lambda q: 1 - q)
        start = m.p_attack(*winprob.START_STATE, winprob.START_BAND)
        line = [[0.0, round(flip(start), 3), "round start"]]
        for (at, a, d, planted, what), tband in zip(story.steps, story.bands, strict=True):
            t = t_of(at, story.buy_end)
            if T_MIN <= t <= T_MAX:
                state = f"{a}v{d}" if ours else f"{d}v{a}"
                team = names.get(team_id, team_id)
                if what == "spike planted":
                    what = "spike planted"
                elif (what == "attacker died") == ours:
                    what = f"{team} lose a player"
                else:
                    what = f"{team} get a kill"
                spike = " · spike down" if planted and what != "spike planted" else ""
                p_team = round(flip(m.p_attack(a, d, planted, tband)), 3)
                line.append([round(t, 2), p_team, f"{what} · {state}{spike}"])
        wp[i] = line

    return {
        "rounds": [
            {
                "i": i,
                "key": f"{r.game_id}:{r.round_num}",  # stable id for links: ?round=<key>
                "date": r.game_started_at[:10],
                "opponent": names.get(r.opponent_id, r.opponent_id),
                "round": r.round_num,
                "side": r.side,
                "won": r.won,
                "win_type": r.win_type,
                "own_buy": r.own_buy,
                "wp": wp.get(i, []),  # [[t, chance this team wins, what happened]]
            }
            for i, r in enumerate(rounds)
        ],
        "events": events,
        "t_min": T_MIN,
        "t_max": T_MAX,
    }
