import asyncio
import json
import math
import os
import random
import string
import time
import uuid
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Dict, List, Optional, Set

from aiohttp import web, WSMsgType

BASE_DIR = Path(__file__).parent
STATIC_DIR = BASE_DIR / "static"

# Arsego (San Giorgio delle Pertiche, PD) default coordinates
ARSEGO_LAT = 45.5401
ARSEGO_LNG = 11.8781

ABILITY_CONFIG = {
    "ghost": {
        "name": "Oscura Posizione",
        "cost": 140,
        "duration": 45,
        "cooldown": 60,
        "description": "Non aggiorna la tua posizione ai cercatori per 45s.",
        "role": "hider",
    },
    "reveal": {
        "name": "Rivela Bersaglio",
        "cost": 200,
        "duration": 20,
        "cooldown": 45,
        "description": "Mostra la posizione esatta di un altro nascondino ai cercatori per 20s.",
        "role": "hider",
    },
    "radar": {
        "name": "Impulso Radar",
        "cost": 100,
        "duration": 15,
        "cooldown": 35,
        "description": "Mostra distanza e direzione esatta di tutti i cercatori per 15s.",
        "role": "hider",
    },
    "decoy": {
        "name": "Falso Segnale",
        "cost": 150,
        "duration": 30,
        "cooldown": 50,
        "description": "Piazza un finto puntino vicino a te per confondere i cercatori per 30s.",
        "role": "hider",
    },
    "turbo": {
        "name": "Turbo Punti x2",
        "cost": 80,
        "duration": 60,
        "cooldown": 90,
        "description": "Raddoppia i punti da sopravvivenza e distanza per 60 secondi!",
        "role": "hider",
    },
    "zone_shield": {
        "name": "Scudo Zona",
        "cost": 120,
        "duration": 30,
        "cooldown": 75,
        "description": "Per 30s i cercatori NON vedono la tua posizione esatta anche se sei fuori dalla safe zone!",
        "role": "hider",
    },
    "fog": {
        "name": "Nebbia di Guerra",
        "cost": 180,
        "duration": 15,
        "cooldown": 90,
        "description": "Oscura la mappa di TUTTI i cercatori con la nebbia per 15s (nasconde tutti i ping)!",
        "role": "hider",
    },
    "scan": {
        "name": "Impulso Cercatore",
        "cost": 0,
        "duration": 0,
        "cooldown": 60,
        "description": "Gratis! Aggiorna subito la posizione di tutti i nascondini (tranne chi usa Oscura Posizione).",
        "role": "seeker",
    },
    "siren": {
        "name": "Sirena Trappola",
        "cost": 110,
        "duration": 4,
        "cooldown": 50,
        "description": "Scegli un giocatore: sul suo telefono suona un allarme fortissimo per 4s!",
        "role": "hider",
    },
}

ALLOWED_AVATARS = {"", "🦊", "👻", "🥷", "🔥", "🦁", "🐸", "🐼", "⚡", "👑"}
ALLOWED_COLORS = {"", "#10b981", "#3b82f6", "#f59e0b", "#a855f7", "#ec4899", "#06b6d4", "#ef4444"}

QUICK_MESSAGES = [
    "🟢 Sono al sicuro!",
    "🚨 Cercatore qui vicino!",
    "🏃 Sto cambiando zona!",
    "🆘 Aiutami!",
]


def offset_latlng(lat: float, lng: float, dist_m: float, bearing_rad: float):
    d_lat = (dist_m * math.cos(bearing_rad)) / 111320.0
    d_lng = (dist_m * math.sin(bearing_rad)) / (111320.0 * max(0.2, math.cos(math.radians(lat))))
    return lat + d_lat, lng + d_lng

QUEST_DEFINITIONS = [
    {"id": "steps_50", "title": "Primi Metri", "desc": "Percorri 50m reali in partita", "target": 50, "reward": 30, "type": "steps"},
    {"id": "steps_250", "title": "Maratoneta di Arsego", "desc": "Percorri 250m reali in partita", "target": 250, "reward": 100, "type": "steps"},
    {"id": "survive_180", "title": "Cuore Impavido", "desc": "Sopravvivi 3 minuti in partita", "target": 180, "reward": 75, "type": "survive_sec"},
    {"id": "safe_shrinks_2", "title": "Nella Safe", "desc": "Supera 2 restringimenti dentro la safe zone", "target": 2, "reward": 80, "type": "safe_shrinks"},
]


def haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Return distance in meters between two WGS84 coordinates."""
    r = 6371000.0
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lng2 - lng1)
    a = math.sin(dphi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def gen_room_code(existing: Set[str]) -> str:
    chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    for _ in range(100):
        code = "".join(random.choices(chars, k=6))
        if code not in existing:
            return code
    return "".join(random.choices(chars, k=8))


@dataclass
class Player:
    id: str
    name: str
    role: str = "hider"  # "hider" | "seeker"
    initial_role: str = "hider"
    is_host: bool = False
    connected: bool = True
    caught: bool = False
    lat: Optional[float] = None
    lng: Optional[float] = None
    accuracy: Optional[float] = None
    last_pos_at: float = 0.0
    last_msg_at: float = 0.0
    # Last position visible to seekers during periodic ping
    ping_lat: Optional[float] = None
    ping_lng: Optional[float] = None
    ping_at: float = 0.0
    out_of_zone: bool = False
    steps: int = 0
    points: int = 0
    ghost_until: float = 0.0
    revealed_until: float = 0.0
    radar_until: float = 0.0
    turbo_until: float = 0.0
    zone_shield_until: float = 0.0
    avatar: str = ""
    color: str = ""
    anchor_lat: Optional[float] = None
    anchor_lng: Optional[float] = None
    anchor_at: float = 0.0
    recent_anchors: List[List[float]] = field(default_factory=list)
    dist_milestone: int = 50
    trail: List[List[float]] = field(default_factory=list)
    cooldowns: Dict[str, float] = field(default_factory=dict)
    completed_quests: List[str] = field(default_factory=list)
    safe_shrinks_survived: int = 0
    abilities_used: int = 0
    catches: int = 0
    drops_collected: int = 0
    flash_start_steps: int = 0
    decoy_lat: Optional[float] = None
    decoy_lng: Optional[float] = None
    decoy_until: float = 0.0
    ws: Optional[web.WebSocketResponse] = field(default=None, repr=False)

    def reset_for_match(self):
        self.initial_role = self.role
        self.caught = False
        self.ping_lat = self.lat
        self.ping_lng = self.lng
        self.ping_at = time.time() if self.lat is not None else 0.0
        self.out_of_zone = False
        self.steps = 0
        self.points = 0
        self.ghost_until = 0.0
        self.revealed_until = 0.0
        self.radar_until = 0.0
        self.turbo_until = 0.0
        self.zone_shield_until = 0.0
        self.anchor_lat = self.lat
        self.anchor_lng = self.lng
        self.anchor_at = time.time() if self.lat is not None else 0.0
        self.recent_anchors = [[self.lat, self.lng]] if (self.lat is not None and self.lng is not None) else []
        self.dist_milestone = 50
        self.trail = [[round(self.lat, 6), round(self.lng, 6)]] if (self.lat is not None and self.lng is not None) else []
        self.cooldowns = {}
        self.completed_quests = []
        self.safe_shrinks_survived = 0
        self.abilities_used = 0
        self.catches = 0
        self.drops_collected = 0
        self.flash_start_steps = 0
        self.decoy_lat = None
        self.decoy_lng = None
        self.decoy_until = 0.0


@dataclass
class RoomSettings:
    center_lat: float = ARSEGO_LAT
    center_lng: float = ARSEGO_LNG
    initial_radius: int = 350  # meters
    min_radius: int = 40       # meters
    match_duration_min: int = 20
    hide_time_sec: int = 60
    shrink_interval_min: int = 3
    shrink_pct: int = 25       # % reduction per shrink
    ping_interval_sec: int = 20
    movement_mode: str = "foot"  # "foot" | "bike"
    # Extra features (ALL ON by default)
    enable_decoy: bool = True
    enable_flash_quests: bool = True
    enable_quick_chat: bool = True
    enable_infection: bool = True
    enable_drops: bool = True
    enable_stats: bool = True


@dataclass
class Room:
    code: str
    host_id: str
    settings: RoomSettings = field(default_factory=RoomSettings)
    players: Dict[str, Player] = field(default_factory=dict)
    phase: str = "lobby"  # "lobby" | "hiding" | "playing" | "ended"
    phase_started_at: float = 0.0
    match_started_at: float = 0.0
    match_ends_at: float = 0.0
    current_radius: float = 350.0
    next_shrink_at: float = 0.0
    shrink_count: int = 0
    shrink_warned: bool = False
    last_ping_at: float = 0.0
    last_survival_tick_at: float = 0.0
    winner: Optional[str] = None  # "hiders" | "seekers"
    end_reason: str = ""
    events: List[dict] = field(default_factory=list)
    # Optional dynamic mechanics state
    drop: Optional[dict] = None          # {"lat": float, "lng": float, "reward": int}
    next_drop_at: float = 0.0
    flash_quest: Optional[dict] = None   # {"title": str, "desc": str, "target": int, "reward": int, "ends_at": float, "winners": []}
    next_flash_at: float = 0.0
    fog_until: float = 0.0
    clues: List[dict] = field(default_factory=list)  # {"id", "lat", "lng", "radius", "label", "expires_at"}
    # Pause state
    paused: bool = False
    paused_at: float = 0.0
    created_at: float = field(default_factory=time.time)
    # Room afternoon win history (persists across reset_lobby!)
    rounds_played: int = 0
    hider_wins: int = 0
    seeker_wins: int = 0
    wins_by_player: Dict[str, dict] = field(default_factory=dict)  # pid -> {"name": str, "wins": int}
    round_history: List[dict] = field(default_factory=list)        # [{"round": int, "winner": str, "mvp": str}]

    def add_event(self, text: str, kind: str = "info"):
        self.events.append({
            "id": str(uuid.uuid4())[:8],
            "ts": time.time(),
            "text": text,
            "kind": kind,
        })
        if len(self.events) > 40:
            self.events = self.events[-40:]


ROOMS: Dict[str, Room] = {}


async def send_json(ws: Optional[web.WebSocketResponse], payload: dict):
    if ws is None or ws.closed:
        return
    try:
        await ws.send_str(json.dumps(payload))
    except Exception:
        pass


def build_state_for_player(room: Room, viewer: Player) -> dict:
    real_now = time.time()
    # Freeze displayed countdowns while paused so nothing ticks during a pause
    now = room.paused_at if (room.paused and room.paused_at) else real_now
    players_view = []

    for p in room.players.values():
        show_exact = False
        show_ping = False
        is_self = p.id == viewer.id
        is_ghost = p.ghost_until > now
        is_revealed = p.revealed_until > now
        is_shielded = p.zone_shield_until > now
        fog_active = room.fog_until > now

        if room.phase in ("lobby", "ended") or is_self:
            show_exact = True
        elif viewer.role == "hider":
            # Hiders see fellow hiders live; see seekers live if radar active or in hiding/playing
            if p.role == "hider":
                show_exact = True
            else:
                # Seekers are visible to hiders (with higher clarity on radar)
                show_exact = True
        elif viewer.role == "seeker":
            if p.role == "seeker" or p.caught:
                show_exact = True
            elif fog_active:
                # Fog of War hides all hiders from seekers (even ping/out-of-zone)!
                show_exact = False
                show_ping = False
            else:
                # Hider visibility for Seekers:
                # 1. If outside safe zone (AND no Scudo Zona!) -> exact live position on every movement!
                # 2. If revealed by ability -> ALWAYS exact live position!
                # 3. Otherwise -> periodic ping position (unless ghosted, then frozen at old ping)
                if (p.out_of_zone and not is_shielded) or is_revealed:
                    show_exact = True
                elif p.ping_lat is not None and p.ping_lng is not None:
                    show_ping = True

        lat = None
        lng = None
        pos_mode = "hidden"
        if show_exact and p.lat is not None:
            lat = p.lat
            lng = p.lng
            pos_mode = "live"
        elif show_ping and p.ping_lat is not None:
            lat = p.ping_lat
            lng = p.ping_lng
            pos_mode = "ping"

        is_out_visible = p.out_of_zone and (is_self or viewer.role != "seeker" or not is_shielded)
        players_view.append({
            "id": p.id,
            "name": p.name,
            "role": p.role,
            "is_host": p.is_host,
            "connected": p.connected,
            "caught": p.caught,
            "lat": lat,
            "lng": lng,
            "accuracy": p.accuracy if (is_self or show_exact) else None,
            "last_pos_at": p.last_pos_at if (p.last_pos_at > 0 and (show_exact or not p.connected)) else None,
            "pos_mode": pos_mode,
            "ping_age": round(now - p.ping_at) if p.ping_at else None,
            "ping_at": p.ping_at if (show_ping and p.ping_at) else None,
            "out_of_zone": is_out_visible,
            "is_ghost": is_ghost,
            "ghost_remaining": max(0, round(p.ghost_until - now)),
            "is_revealed": is_revealed,
            "revealed_remaining": max(0, round(p.revealed_until - now)),
            "is_shielded": is_shielded,
            "avatar": p.avatar,
            "color": p.color,
            "steps": p.steps if is_self else None,
            "points": p.points if is_self else None,
        })

    # Viewer quests progress
    survive_sec = 0
    if room.phase == "playing" and not viewer.caught:
        survive_sec = int(now - room.match_started_at)

    quests_view = []
    for q in QUEST_DEFINITIONS:
        progress = 0
        if q["type"] == "steps":
            progress = viewer.steps
        elif q["type"] == "survive_sec":
            progress = survive_sec
        elif q["type"] == "safe_shrinks":
            progress = viewer.safe_shrinks_survived
        quests_view.append({
            **q,
            "progress": min(progress, q["target"]),
            "completed": q["id"] in viewer.completed_quests,
        })

    abilities_view = []
    for key, cfg in ABILITY_CONFIG.items():
        allowed_role = cfg.get("role")
        if allowed_role and viewer.role != allowed_role:
            continue
        cd_until = viewer.cooldowns.get(key, 0.0)
        abilities_view.append({
            "id": key,
            **cfg,
            "cooldown_remaining": max(0, round(cd_until - now)),
        })

    # Active decoy markers visible to seekers (as fake hider pings; hidden under fog)
    decoys_view = []
    if room.phase == "playing":
        for p in room.players.values():
            if p.decoy_until > now and p.decoy_lat is not None and p.decoy_lng is not None:
                if (viewer.role == "seeker" and room.fog_until <= now) or p.id == viewer.id:
                    decoys_view.append({
                        "id": f"decoy-{p.id}",
                        "name": p.name,
                        "lat": p.decoy_lat,
                        "lng": p.decoy_lng,
                        "is_own": p.id == viewer.id,
                    })

    # Flash quest progress for viewer (hiders only)
    flash_view = None
    if (
        room.settings.enable_flash_quests
        and room.flash_quest
        and room.flash_quest["ends_at"] > now
        and viewer.role == "hider"
        and not viewer.caught
    ):
        fq = room.flash_quest
        prog = max(0, viewer.steps - viewer.flash_start_steps)
        flash_view = {
            "title": fq["title"],
            "desc": fq["desc"],
            "target": fq["target"],
            "reward": fq["reward"],
            "progress": min(prog, fq["target"]),
            "remaining": max(0, round(fq["ends_at"] - now)),
            "completed": viewer.id in fq["winners"],
        }

    # End-game stats leaderboard
    stats_view = None
    if room.settings.enable_stats and room.phase == "ended":
        board = []
        for p in room.players.values():
            score = p.steps + p.abilities_used * 60 + p.catches * 120 + p.drops_collected * 80
            board.append({
                "id": p.id,
                "name": p.name,
                "role": p.role,
                "steps": p.steps,
                "abilities_used": p.abilities_used,
                "catches": p.catches,
                "drops_collected": p.drops_collected,
                "score": score,
            })
        board.sort(key=lambda x: x["score"], reverse=True)
        stats_view = board

    # End-game replay trails
    trails_view = None
    if room.phase == "ended":
        trails_view = [
            {"id": p.id, "name": p.name, "role": p.role, "points": p.trail}
            for p in room.players.values()
            if len(p.trail) >= 2
        ]

    # Approximate clue rings ("Impronte Luminose") visible only to seekers
    clues_view = []
    if room.phase == "playing" and viewer.role == "seeker":
        for c in room.clues:
            if c["expires_at"] > now:
                clues_view.append({
                    "id": c["id"],
                    "lat": c["lat"],
                    "lng": c["lng"],
                    "radius": c["radius"],
                    "label": c["label"],
                    "remaining": max(0, round(c["expires_at"] - now)),
                })

    return {
        "type": "state",
        "server_time": real_now,
        "room": {
            "code": room.code,
            "host_id": room.host_id,
            "phase": room.phase,
            "phase_started_at": room.phase_started_at,
            "match_started_at": room.match_started_at,
            "match_ends_at": room.match_ends_at,
            "current_radius": round(room.current_radius, 1),
            "next_shrink_at": room.next_shrink_at,
            "shrink_count": room.shrink_count,
            "winner": room.winner,
            "end_reason": room.end_reason,
            "settings": asdict(room.settings),
            "events": room.events[-15:],
            "drop": room.drop if room.settings.enable_drops else None,
            "flash_quest": flash_view,
            "decoys": decoys_view,
            "clues": clues_view,
            "quick_messages": QUICK_MESSAGES if room.settings.enable_quick_chat else [],
            "stats": stats_view,
            "trails": trails_view,
            "fog_remaining": max(0, round(room.fog_until - now)) if room.phase == "playing" else 0,
            "paused": room.paused,
            "paused_at": room.paused_at,
            "history": {
                "rounds_played": room.rounds_played,
                "hider_wins": room.hider_wins,
                "seeker_wins": room.seeker_wins,
                "wins_by_player": sorted(
                    room.wins_by_player.values(),
                    key=lambda x: x["wins"],
                    reverse=True,
                ),
                "rounds": room.round_history[-8:],
            },
        },
        "self": {
            "id": viewer.id,
            "name": viewer.name,
            "role": viewer.role,
            "is_host": viewer.is_host,
            "caught": viewer.caught,
            "steps": viewer.steps,
            "points": viewer.points,
            "out_of_zone": viewer.out_of_zone,
            "avatar": viewer.avatar,
            "color": viewer.color,
            "ghost_remaining": max(0, round(viewer.ghost_until - now)),
            "revealed_remaining": max(0, round(viewer.revealed_until - now)),
            "radar_remaining": max(0, round(viewer.radar_until - now)),
            "turbo_remaining": max(0, round(viewer.turbo_until - now)),
            "zone_shield_remaining": max(0, round(viewer.zone_shield_until - now)),
        },
        "players": players_view,
        "quests": quests_view,
        "abilities": abilities_view,
    }


async def broadcast_room(room: Room):
    tasks = []
    for p in list(room.players.values()):
        if p.ws is not None and not p.ws.closed:
            tasks.append(send_json(p.ws, build_state_for_player(room, p)))
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


def evaluate_quests(room: Room, player: Player, now: float) -> bool:
    if room.phase != "playing" or player.caught:
        return False
    completed_any = False
    survive_sec = int(now - room.match_started_at)
    for q in QUEST_DEFINITIONS:
        if q["id"] in player.completed_quests:
            continue
        val = 0
        if q["type"] == "steps":
            val = player.steps
        elif q["type"] == "survive_sec":
            val = survive_sec
        elif q["type"] == "safe_shrinks":
            val = player.safe_shrinks_survived
        if val >= q["target"]:
            player.completed_quests.append(q["id"])
            player.points += q["reward"]
            room.add_event(f"🏆 {player.name} ha completato '{q['title']}' (+{q['reward']} pt)!", "quest")
            completed_any = True
    return completed_any


def record_round_result(room: Room, winner: str):
    room.rounds_played += 1
    if winner == "hiders":
        room.hider_wins += 1
    else:
        room.seeker_wins += 1
    winning_role = "hider" if winner == "hiders" else "seeker"
    mvp_name = ""
    best_score = -1
    for p in room.players.values():
        score = p.steps + p.abilities_used * 60 + p.catches * 120 + p.drops_collected * 80
        if score > best_score:
            best_score = score
            mvp_name = p.name
        if p.initial_role == winning_role:
            entry = room.wins_by_player.setdefault(p.id, {"name": p.name, "wins": 0})
            entry["name"] = p.name
            entry["wins"] += 1
    room.round_history.append({
        "round": room.rounds_played,
        "winner": winner,
        "mvp": mvp_name,
    })
    if len(room.round_history) > 10:
        room.round_history = room.round_history[-10:]


def check_victory(room: Room):
    if room.phase not in ("hiding", "playing"):
        return
    hiders = [p for p in room.players.values() if p.role == "hider"]
    alive_hiders = [p for p in hiders if not p.caught]
    if not alive_hiders:
        room.phase = "ended"
        room.paused = False
        room.winner = "seekers"
        room.end_reason = (
            "Tutti i nascondini sono stati infettati!"
            if room.settings.enable_infection
            else "Tutti i nascondini sono stati catturati!"
        )
        record_round_result(room, "seekers")
        room.add_event(
            "🧟 Tutti infettati! Vincono i Cercatori!"
            if room.settings.enable_infection
            else "🚨 Tutti i nascondini catturati! Vincono i Cercatori!",
            "win",
        )


async def game_loop():
    while True:
        await asyncio.sleep(1.0)
        now = time.time()
        # Clean up dead empty rooms older than 2 hours
        for code in list(ROOMS.keys()):
            rm = ROOMS[code]
            if not any(p.connected for p in rm.players.values()):
                last_act = max([p.last_pos_at for p in rm.players.values()] + [rm.phase_started_at, rm.match_started_at, rm.created_at])
                if last_act > 0 and (now - last_act) > 7200:
                    ROOMS.pop(code, None)
        for room in list(ROOMS.values()):
            try:
                if room.paused:
                    continue
                changed = False

                if room.phase == "hiding":
                    elapsed = now - room.phase_started_at
                    if elapsed >= room.settings.hide_time_sec:
                        room.phase = "playing"
                        room.match_started_at = now
                        room.match_ends_at = now + room.settings.match_duration_min * 60
                        room.next_shrink_at = now + room.settings.shrink_interval_min * 60
                        room.last_ping_at = now
                        room.last_survival_tick_at = now
                        room.shrink_warned = False
                        room.drop = None
                        room.next_drop_at = now + 90  # first drop after 1.5 min if enabled
                        room.flash_quest = None
                        room.next_flash_at = now + 120  # first flash quest after 2 min if enabled
                        # Initial ping for all hiders
                        for p in room.players.values():
                            if p.lat is not None and p.lng is not None:
                                p.ping_lat = p.lat
                                p.ping_lng = p.lng
                                p.ping_at = now
                        room.add_event("🔥 Tempo scaduto! I Cercatori sono partiti!", "alert")
                        changed = True

                elif room.phase == "playing":
                    # Check match timer
                    if now >= room.match_ends_at:
                        room.phase = "ended"
                        room.paused = False
                        room.winner = "hiders"
                        room.end_reason = "Tempo scaduto! I nascondini hanno resistito."
                        record_round_result(room, "hiders")
                        room.add_event("🎉 Tempo scaduto! Vincono i Nascondini!", "win")
                        changed = True
                    else:
                        # Check shrink warning (30s before)
                        if not room.shrink_warned and (room.next_shrink_at - now) <= 30 and room.current_radius > room.settings.min_radius:
                            room.shrink_warned = True
                            room.add_event("⚠️ La safe zone si restringe tra 30 secondi!", "warn")
                            changed = True

                        # Check zone shrink
                        if now >= room.next_shrink_at:
                            if room.current_radius > room.settings.min_radius:
                                factor = 1.0 - (room.settings.shrink_pct / 100.0)
                                new_r = max(room.settings.min_radius, room.current_radius * factor)
                                room.current_radius = round(new_r, 1)
                                room.shrink_count += 1
                                room.add_event(f"🌀 Safe zone ristretta a {round(room.current_radius)}m!", "warn")
                                # Reward hiders inside safe zone and immediately re-evaluate out_of_zone for stationary players
                                for p in room.players.values():
                                    if p.lat is not None and p.lng is not None:
                                        d_center = haversine_m(p.lat, p.lng, room.settings.center_lat, room.settings.center_lng)
                                        was_out = p.out_of_zone
                                        p.out_of_zone = d_center > room.current_radius
                                        if not was_out and p.out_of_zone and p.role == "hider" and not p.caught and p.zone_shield_until <= now:
                                            room.add_event(
                                                f"🚨 {p.name} è ora FUORI DALLA SAFE ZONE! Posizione visibile!",
                                                "danger",
                                            )
                                    if p.role == "hider" and not p.caught and not p.out_of_zone:
                                        p.safe_shrinks_survived += 1
                                        evaluate_quests(room, p, now)
                            room.next_shrink_at = now + room.settings.shrink_interval_min * 60
                            room.shrink_warned = False
                            changed = True

                        # Periodic ping for hiders (respecting ghost ability)
                        if (now - room.last_ping_at) >= room.settings.ping_interval_sec:
                            room.last_ping_at = now
                            for p in room.players.values():
                                if p.role == "hider" and not p.caught and p.lat is not None:
                                    if p.ghost_until <= now:
                                        p.ping_lat = p.lat
                                        p.ping_lng = p.lng
                                        p.ping_at = now
                            changed = True

                        # Primary points: survival time (+5 pt every 10s, +10 with Turbo x2) for alive hiders inside safe zone
                        if (now - room.last_survival_tick_at) >= 10.0:
                            room.last_survival_tick_at = now
                            for p in room.players.values():
                                if p.role == "hider" and not p.caught and not p.out_of_zone:
                                    mult = 2 if p.turbo_until > now else 1
                                    p.points += 5 * mult
                            changed = True

                        # Evaluate time-based quests
                        for p in room.players.values():
                            if evaluate_quests(room, p, now):
                                changed = True

                        # Optional: spawn golden point drop inside safe zone
                        if room.settings.enable_drops and room.drop is None and now >= room.next_drop_at:
                            r = max(20.0, room.current_radius * 0.72) * math.sqrt(random.random())
                            ang = random.uniform(0, 2 * math.pi)
                            d_lat, d_lng = offset_latlng(room.settings.center_lat, room.settings.center_lng, r, ang)
                            room.drop = {"lat": d_lat, "lng": d_lng, "reward": 100}
                            room.add_event("💰 Cassa Punti comparsa nella safe zone! (+100 pt al primo nascondino)", "quest")
                            changed = True

                        # Optional: flash quest lifecycle
                        if room.settings.enable_flash_quests:
                            if room.flash_quest and now >= room.flash_quest["ends_at"]:
                                room.flash_quest = None
                                room.next_flash_at = now + 180
                                changed = True
                            elif room.flash_quest is None and now >= room.next_flash_at:
                                target_steps = random.choice([30, 45, 60])
                                room.flash_quest = {
                                    "title": "Sfida Lampo!",
                                    "desc": f"Percorri {target_steps}m reali in 60s",
                                    "target": target_steps,
                                    "reward": 80,
                                    "ends_at": now + 60,
                                    "winners": [],
                                }
                                for p in room.players.values():
                                    p.flash_start_steps = p.steps
                                room.add_event(f"⚡ SFIDA LAMPO: percorri {target_steps}m reali in 60s (+80 pt)!", "quest")
                                changed = True

                        # Expire active effects, clues, and cooldowns promptly (no stuck "0s" / fog overlays!)
                        if room.fog_until > 0 and now >= room.fog_until:
                            room.fog_until = 0.0
                            changed = True
                        if room.clues:
                            kept_clues = [c for c in room.clues if c["expires_at"] > now]
                            if len(kept_clues) != len(room.clues):
                                room.clues = kept_clues
                                changed = True
                        for p in room.players.values():
                            for attr in ("ghost_until", "revealed_until", "radar_until", "turbo_until", "zone_shield_until"):
                                val = getattr(p, attr)
                                if val > 0 and now >= val:
                                    setattr(p, attr, 0.0)
                                    changed = True
                            if p.decoy_until > 0 and now >= p.decoy_until:
                                p.decoy_until = 0.0
                                p.decoy_lat = None
                                p.decoy_lng = None
                                changed = True
                            for k in list(p.cooldowns.keys()):
                                if now >= p.cooldowns[k]:
                                    del p.cooldowns[k]
                                    changed = True

                if changed:
                    await broadcast_room(room)
            except Exception:
                continue


async def ws_handler(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse(heartbeat=20.0)
    await ws.prepare(request)

    current_room: Optional[Room] = None
    current_player: Optional[Player] = None

    try:
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                data = json.loads(msg.data)
            except json.JSONDecodeError:
                continue
            if not isinstance(data, dict):
                continue

            action = data.get("action")
            try:
                if action == "create_room":
                    name = (data.get("name") or "Giocatore").strip()[:20] or "Giocatore"
                    player_id = data.get("player_id") or str(uuid.uuid4())
                    code = gen_room_code(set(ROOMS.keys()))
                    room = Room(code=code, host_id=player_id)
                    player = Player(id=player_id, name=name, role="hider", is_host=True, ws=ws)
                    room.players[player_id] = player
                    room.add_event(f"🏠 Stanza {code} creata da {name}.", "info")
                    ROOMS[code] = room
                    current_room = room
                    current_player = player
                    await send_json(ws, {"type": "joined", "room_code": code, "player_id": player_id})
                    await broadcast_room(room)

                elif action == "join_room":
                    code = (data.get("code") or "").strip().upper()
                    name = (data.get("name") or "Giocatore").strip()[:20] or "Giocatore"
                    player_id = data.get("player_id") or str(uuid.uuid4())

                    room = ROOMS.get(code)
                    if not room:
                        await send_json(ws, {"type": "error", "message": f"Stanza '{code}' non trovata."})
                        continue

                    if player_id in room.players:
                        player = room.players[player_id]
                        player.name = name
                        player.connected = True
                        player.ws = ws
                        room.add_event(f"🔄 {name} si è riconnesso.", "info")
                    else:
                        if room.phase not in ("lobby", "ended"):
                            # Allow late join as caught/spectator or hider? Let's allow joining as hider if hiding, else seeker/spectator
                            role = "seeker" if room.phase == "playing" else "hider"
                        else:
                            role = "hider"
                        player = Player(id=player_id, name=name, role=role, initial_role=role, is_host=False, ws=ws)
                        room.players[player_id] = player
                        room.add_event(f"👋 {name} è entrato nella partita.", "info")

                    current_room = room
                    current_player = player
                    await send_json(ws, {"type": "joined", "room_code": code, "player_id": player_id})
                    await broadcast_room(room)

                elif action == "leave_room" and current_room and current_player:
                    left_room = current_room
                    leaving_player = current_player
                    was_host = leaving_player.is_host
                    left_room.players.pop(leaving_player.id, None)
                    current_room = None
                    current_player = None
                    if not left_room.players:
                        ROOMS.pop(left_room.code, None)
                    else:
                        left_room.add_event(f"👋 {leaving_player.name} è uscito dalla stanza.", "info")
                        if was_host:
                            connected_players = [p for p in left_room.players.values() if p.connected]
                            new_host = connected_players[0] if connected_players else next(iter(left_room.players.values()))
                            new_host.is_host = True
                            left_room.host_id = new_host.id
                            left_room.add_event(f"👑 {new_host.name} è ora il nuovo Host!", "info")
                        if left_room.phase in ("hiding", "playing"):
                            remaining_seekers = [p for p in left_room.players.values() if p.role == "seeker"]
                            if not remaining_seekers:
                                left_room.phase = "ended"
                                left_room.paused = False
                                left_room.winner = "hiders"
                                left_room.end_reason = "I cercatori hanno lasciato la stanza!"
                                record_round_result(left_room, "hiders")
                                left_room.add_event("🎉 Cercatori usciti! Vincono i Nascondini!", "win")
                            else:
                                check_victory(left_room)
                        await broadcast_room(left_room)
                    await send_json(ws, {"type": "left"})

                elif action == "update_settings" and current_room and current_player:
                    if not current_player.is_host or current_room.phase != "lobby":
                        continue
                    s = current_room.settings
                    if "center_lat" in data and "center_lng" in data:
                        clat = float(data["center_lat"])
                        clng = float(data["center_lng"])
                        if math.isfinite(clat) and math.isfinite(clng) and -90 <= clat <= 90 and -180 <= clng <= 180:
                            s.center_lat = clat
                            s.center_lng = clng
                    if "initial_radius" in data:
                        s.initial_radius = max(50, min(3000, int(data["initial_radius"])))
                        current_room.current_radius = float(s.initial_radius)
                    if "min_radius" in data:
                        s.min_radius = max(15, min(500, int(data["min_radius"])))
                    if s.min_radius > s.initial_radius:
                        s.min_radius = s.initial_radius
                    if "match_duration_min" in data:
                        s.match_duration_min = max(3, min(120, int(data["match_duration_min"])))
                    if "hide_time_sec" in data:
                        s.hide_time_sec = max(10, min(300, int(data["hide_time_sec"])))
                    if "shrink_interval_min" in data:
                        s.shrink_interval_min = max(1, min(20, int(data["shrink_interval_min"])))
                    if "shrink_pct" in data:
                        s.shrink_pct = max(10, min(50, int(data["shrink_pct"])))
                    if "ping_interval_sec" in data:
                        s.ping_interval_sec = max(5, min(60, int(data["ping_interval_sec"])))
                    if "movement_mode" in data and data["movement_mode"] in ("foot", "bike"):
                        s.movement_mode = data["movement_mode"]
                    for bool_key in (
                        "enable_decoy",
                        "enable_flash_quests",
                        "enable_quick_chat",
                        "enable_infection",
                        "enable_drops",
                        "enable_stats",
                    ):
                        if bool_key in data:
                            setattr(s, bool_key, bool(data[bool_key]))
                    await broadcast_room(current_room)

                elif action == "set_profile" and current_room and current_player:
                    av = str(data.get("avatar") if "avatar" in data else current_player.avatar)
                    col = str(data.get("color") if "color" in data else current_player.color)
                    if av in ALLOWED_AVATARS:
                        current_player.avatar = av
                    if col in ALLOWED_COLORS:
                        current_player.color = col
                    await broadcast_room(current_room)

                elif action == "set_role" and current_room and current_player:
                    if current_room.phase != "lobby":
                        continue
                    target_id = data.get("target_id") or current_player.id
                    role = data.get("role")
                    if role not in ("hider", "seeker"):
                        continue
                    if target_id == current_player.id or current_player.is_host:
                        target = current_room.players.get(target_id)
                        if target:
                            target.role = role
                            await broadcast_room(current_room)

                elif action == "randomize_roles" and current_room and current_player:
                    if not current_player.is_host or current_room.phase != "lobby":
                        continue
                    plist = list(current_room.players.values())
                    if len(plist) >= 2:
                        chosen = random.choice(plist)
                        for p in plist:
                            p.role = "seeker" if p.id == chosen.id else "hider"
                        current_room.add_event(f"🎲 Ruoli sorteggiati! {chosen.name} è il Cercatore.", "info")
                        await broadcast_room(current_room)

                elif action == "start_game" and current_room and current_player:
                    if not current_player.is_host or current_room.phase not in ("lobby", "ended"):
                        continue
                    seekers = [p for p in current_room.players.values() if p.role == "seeker"]
                    hiders = [p for p in current_room.players.values() if p.role == "hider"]
                    if not seekers or not hiders:
                        await send_json(ws, {"type": "error", "message": "Servono almeno 1 Cercatore e 1 Nascondino per iniziare!"})
                        continue

                    now = time.time()
                    current_room.phase = "hiding"
                    current_room.phase_started_at = now
                    current_room.current_radius = float(current_room.settings.initial_radius)
                    current_room.shrink_count = 0
                    current_room.shrink_warned = False
                    current_room.winner = None
                    current_room.end_reason = ""
                    current_room.drop = None
                    current_room.flash_quest = None
                    current_room.fog_until = 0.0
                    current_room.clues = []
                    current_room.paused = False
                    current_room.paused_at = 0.0
                    for p in current_room.players.values():
                        p.reset_for_match()
                    current_room.add_event(
                        f"🏃 Partita iniziata! {current_room.settings.hide_time_sec}s per nascondersi!",
                        "alert",
                    )
                    await broadcast_room(current_room)

                elif action == "reset_lobby" and current_room and current_player:
                    if not current_player.is_host:
                        continue
                    current_room.phase = "lobby"
                    current_room.current_radius = float(current_room.settings.initial_radius)
                    current_room.shrink_count = 0
                    current_room.shrink_warned = False
                    current_room.winner = None
                    current_room.end_reason = ""
                    current_room.drop = None
                    current_room.flash_quest = None
                    current_room.fog_until = 0.0
                    current_room.clues = []
                    current_room.paused = False
                    current_room.paused_at = 0.0
                    for p in current_room.players.values():
                        p.reset_for_match()
                    if data.get("reason") == "close":
                        current_room.add_event(
                            f"⏹️ {current_player.name} ha chiuso la partita! Tornati in lobby.",
                            "warn",
                        )
                    else:
                        current_room.add_event("🔄 Tornati in lobby.", "info")
                    await broadcast_room(current_room)

                elif action == "toggle_pause" and current_room and current_player:
                    if not current_player.is_host or current_room.phase not in ("hiding", "playing"):
                        continue
                    now = time.time()
                    if not current_room.paused:
                        current_room.paused = True
                        current_room.paused_at = now
                        current_room.add_event(f"⏸️ Partita messa in PAUSA da {current_player.name}.", "warn")
                    else:
                        delta = max(0.0, now - current_room.paused_at)
                        current_room.paused = False
                        current_room.paused_at = 0.0
                        # Shift every active timestamp forward so zero seconds are lost
                        if current_room.phase_started_at:
                            current_room.phase_started_at += delta
                        if current_room.match_started_at:
                            current_room.match_started_at += delta
                        if current_room.match_ends_at:
                            current_room.match_ends_at += delta
                        if current_room.next_shrink_at:
                            current_room.next_shrink_at += delta
                        if current_room.last_ping_at:
                            current_room.last_ping_at += delta
                        if current_room.last_survival_tick_at:
                            current_room.last_survival_tick_at += delta
                        if current_room.next_drop_at:
                            current_room.next_drop_at += delta
                        if current_room.next_flash_at:
                            current_room.next_flash_at += delta
                        if current_room.fog_until > 0:
                            current_room.fog_until += delta
                        if current_room.flash_quest:
                            current_room.flash_quest["ends_at"] += delta
                        for c in current_room.clues:
                            c["expires_at"] += delta
                        for p in current_room.players.values():
                            if p.ghost_until > 0:
                                p.ghost_until += delta
                            if p.revealed_until > 0:
                                p.revealed_until += delta
                            if p.radar_until > 0:
                                p.radar_until += delta
                            if p.turbo_until > 0:
                                p.turbo_until += delta
                            if p.zone_shield_until > 0:
                                p.zone_shield_until += delta
                            if p.decoy_until > 0:
                                p.decoy_until += delta
                            if p.ping_at > 0:
                                p.ping_at += delta
                            if p.anchor_at > 0:
                                p.anchor_at += delta
                            if p.connected and p.last_pos_at > 0:
                                p.last_pos_at = min(now, p.last_pos_at + delta)
                            for k in list(p.cooldowns.keys()):
                                p.cooldowns[k] += delta
                        current_room.add_event(f"▶️ Partita RIPRESA da {current_player.name}!", "alert")
                    await broadcast_room(current_room)

                elif action == "reset_points" and current_room and current_player:
                    if not current_player.is_host:
                        continue
                    target_id = data.get("target_id")
                    if target_id:
                        target = current_room.players.get(target_id)
                        if not target:
                            continue
                        target.points = 0
                        current_room.add_event(f"🔄 {current_player.name} ha azzerato i punti di {target.name}!", "warn")
                    else:
                        for p in current_room.players.values():
                            p.points = 0
                        current_room.add_event(f"🔄 {current_player.name} ha azzerato i punti di tutti!", "warn")
                    await broadcast_room(current_room)

                elif action == "update_location" and current_room and current_player:
                    lat = data.get("lat")
                    lng = data.get("lng")
                    accuracy = data.get("accuracy")
                    if lat is None or lng is None:
                        continue
                    lat_f = float(lat)
                    lng_f = float(lng)
                    if not (math.isfinite(lat_f) and math.isfinite(lng_f) and -90 <= lat_f <= 90 and -180 <= lng_f <= 180):
                        continue

                    acc_clean = None
                    if accuracy is not None:
                        acc_f = float(accuracy)
                        if math.isfinite(acc_f) and acc_f >= 0:
                            acc_clean = acc_f

                    now = time.time()
                    current_player.lat = lat_f
                    current_player.lng = lng_f
                    current_player.accuracy = acc_clean
                    current_player.last_pos_at = now

                    # Check safe zone
                    dist = haversine_m(
                        current_player.lat,
                        current_player.lng,
                        current_room.settings.center_lat,
                        current_room.settings.center_lng,
                    )
                    was_out = current_player.out_of_zone
                    is_out = dist > current_room.current_radius
                    current_player.out_of_zone = is_out

                    if current_room.phase == "playing" and not current_room.paused and current_player.role == "hider" and not current_player.caught:
                        if not was_out and is_out:
                            if current_player.zone_shield_until <= now:
                                current_room.add_event(
                                    f"🚨 {current_player.name} è FUORI DALLA SAFE ZONE! Posizione visibile!",
                                    "danger",
                                )
                        elif was_out and not is_out:
                            if current_player.zone_shield_until <= now:
                                current_room.add_event(f"✅ {current_player.name} è rientrato nella safe zone.", "info")

                    # Check golden drop pickup (optional)
                    if (
                        current_room.settings.enable_drops
                        and not current_room.paused
                        and current_room.drop is not None
                        and current_room.phase == "playing"
                        and current_player.role == "hider"
                        and not current_player.caught
                    ):
                        d_drop = haversine_m(
                            current_player.lat,
                            current_player.lng,
                            current_room.drop["lat"],
                            current_room.drop["lng"],
                        )
                        if d_drop <= 22.0:
                            reward = current_room.drop["reward"]
                            current_player.points += reward
                            current_player.drops_collected += 1
                            current_room.drop = None
                            current_room.next_drop_at = now + 150
                            current_room.add_event(f"💰 {current_player.name} ha preso la Cassa Punti (+{reward} pt)!", "quest")

                    # Record trail breadcrumb during hiding/playing (max 120 points)
                    trail_step = 20.0 if current_room.settings.movement_mode == "bike" else 8.0
                    if current_room.phase in ("hiding", "playing") and len(current_player.trail) < 120:
                        if not current_player.trail:
                            current_player.trail.append([round(current_player.lat, 6), round(current_player.lng, 6)])
                        else:
                            last_pt = current_player.trail[-1]
                            if haversine_m(last_pt[0], last_pt[1], current_player.lat, current_player.lng) >= trail_step:
                                current_player.trail.append([round(current_player.lat, 6), round(current_player.lng, 6)])

                    # Server-verified anti-drift GPS real meters & points (1 pt every 50m)
                    if current_room.phase in ("hiding", "playing") and not current_room.paused and not current_player.caught:
                        acc_val = current_player.accuracy if current_player.accuracy is not None else 999.0
                        # Only count distance when GPS accuracy is genuinely good (<= 25m)
                        if acc_val <= 25.0:
                            if current_player.anchor_lat is None or current_player.anchor_lng is None:
                                current_player.anchor_lat = current_player.lat
                                current_player.anchor_lng = current_player.lng
                                current_player.anchor_at = now
                                current_player.recent_anchors = [[current_player.lat, current_player.lng]]
                            else:
                                move_m = haversine_m(
                                    current_player.anchor_lat,
                                    current_player.anchor_lng,
                                    current_player.lat,
                                    current_player.lng,
                                )
                                dt = max(0.5, now - current_player.anchor_at)
                                speed = move_m / dt
                                is_bike = current_room.settings.movement_mode == "bike"
                                min_move = max(8.0, acc_val * 0.9)
                                max_speed = 22.0 if is_bike else 10.0

                                # Reject bounce/drift back near any of the last 4 confirmed anchors
                                near_recent = any(
                                    haversine_m(a[0], a[1], current_player.lat, current_player.lng) < 10.0
                                    for a in current_player.recent_anchors
                                )

                                if move_m < 5.0:
                                    # Keep anchor_at fresh while stationary so sprinting after hiding isn't rejected!
                                    current_player.anchor_at = now
                                elif move_m >= min_move and not near_recent and 0.35 <= speed <= max_speed:
                                    # Cap per update to prevent GPS jump spikes
                                    capped_m = int(min(round(move_m), 45))
                                    current_player.anchor_lat = current_player.lat
                                    current_player.anchor_lng = current_player.lng
                                    current_player.anchor_at = now
                                    current_player.recent_anchors.append([current_player.lat, current_player.lng])
                                    if len(current_player.recent_anchors) > 4:
                                        current_player.recent_anchors = current_player.recent_anchors[-4:]

                                    current_player.steps += capped_m  # stored as verified real meters
                                    multiplier = 2 if current_player.turbo_until > now else 1

                                    # Distance bonus: ONLY +1 pt every 50 real meters (x2 with Turbo) -> immune to GPS drift!
                                    while current_player.steps >= current_player.dist_milestone:
                                        current_player.dist_milestone += 50
                                        current_player.points += 1 * multiplier

                                    evaluate_quests(current_room, current_player, now)
                                    # Check flash quest completion (hiders only)
                                    if (
                                        current_room.settings.enable_flash_quests
                                        and current_player.role == "hider"
                                        and current_room.flash_quest
                                        and current_room.flash_quest["ends_at"] > now
                                        and current_player.id not in current_room.flash_quest["winners"]
                                    ):
                                        fq = current_room.flash_quest
                                        if (current_player.steps - current_player.flash_start_steps) >= fq["target"]:
                                            fq["winners"].append(current_player.id)
                                            current_player.points += fq["reward"]
                                            current_room.add_event(f"⚡ {current_player.name} ha vinto la Sfida Lampo (+{fq['reward']} pt)!", "quest")

                    await broadcast_room(current_room)

                elif action == "use_ability" and current_room and current_player:
                    if current_room.phase != "playing" or current_player.caught:
                        continue
                    if current_room.paused:
                        await send_json(ws, {"type": "toast", "message": "⏸️ Partita in pausa!"})
                        continue
                    ability_id = data.get("ability_id")
                    cfg = ABILITY_CONFIG.get(ability_id)
                    if not cfg:
                        continue
                    now = time.time()
                    if current_player.cooldowns.get(ability_id, 0.0) > now:
                        await send_json(ws, {"type": "error", "message": "Abilità ancora in ricarica!"})
                        continue
                    if current_player.points < cfg["cost"]:
                        await send_json(ws, {"type": "error", "message": f"Servono {cfg['cost']} punti!"})
                        continue
                    allowed_role = cfg.get("role")
                    if allowed_role and current_player.role != allowed_role:
                        await send_json(ws, {"type": "error", "message": "Abilità riservata all'altro ruolo!"})
                        continue

                    if ability_id == "ghost":
                        current_player.points -= cfg["cost"]
                        current_player.ghost_until = now + cfg["duration"]
                        current_player.cooldowns[ability_id] = now + cfg["cooldown"]
                        current_player.abilities_used += 1
                        current_room.add_event(f"👻 Qualcuno ha attivato Oscura Posizione!", "ability")

                    elif ability_id == "reveal":
                        target_id = data.get("target_id")
                        target = current_room.players.get(target_id)
                        if not target or target.id == current_player.id or target.caught or target.role != "hider":
                            await send_json(ws, {"type": "error", "message": "Seleziona un nascondino valido da rivelare!"})
                            continue
                        current_player.points -= cfg["cost"]
                        target.revealed_until = now + cfg["duration"]
                        current_player.cooldowns[ability_id] = now + cfg["cooldown"]
                        current_player.abilities_used += 1
                        current_room.add_event(
                            f"🎯 {current_player.name} ha RIVELATO la posizione di {target.name} per {cfg['duration']}s!",
                            "danger",
                        )

                    elif ability_id == "radar":
                        current_player.points -= cfg["cost"]
                        current_player.radar_until = now + cfg["duration"]
                        current_player.cooldowns[ability_id] = now + cfg["cooldown"]
                        current_player.abilities_used += 1
                        await send_json(ws, {"type": "toast", "message": "📡 Impulso Radar attivo per 15s!"})

                    elif ability_id == "decoy":
                        if current_player.lat is None or current_player.lng is None:
                            await send_json(ws, {"type": "error", "message": "GPS non ancora pronto!"})
                            continue
                        current_player.points -= cfg["cost"]
                        current_player.abilities_used += 1
                        current_player.cooldowns[ability_id] = now + cfg["cooldown"]
                        # Place decoy scaled to current safe zone radius, kept inside safe zone if caster is inside
                        max_d = max(25.0, min(135.0, current_room.current_radius * 0.65))
                        min_d = min(75.0, max_d * 0.45)
                        dist_m = random.uniform(min_d, max_d)
                        d_lat, d_lng = offset_latlng(current_player.lat, current_player.lng, dist_m, random.uniform(0, 2 * math.pi))
                        if haversine_m(d_lat, d_lng, current_room.settings.center_lat, current_room.settings.center_lng) > current_room.current_radius * 0.9:
                            # Fallback: place inside safe zone on a random ring
                            r_in = max(12.0, current_room.current_radius * 0.7) * math.sqrt(random.random())
                            d_lat, d_lng = offset_latlng(current_room.settings.center_lat, current_room.settings.center_lng, r_in, random.uniform(0, 2 * math.pi))
                        current_player.decoy_lat = d_lat
                        current_player.decoy_lng = d_lng
                        current_player.decoy_until = now + cfg["duration"]
                        current_room.add_event("🎭 Qualcuno ha piazzato un Falso Segnale!", "ability")

                    elif ability_id == "turbo":
                        current_player.points -= cfg["cost"]
                        current_player.turbo_until = now + cfg["duration"]
                        current_player.cooldowns[ability_id] = now + cfg["cooldown"]
                        current_player.abilities_used += 1
                        await send_json(ws, {"type": "toast", "message": "⚡ Turbo Punti x2 attivo per 60s!"})

                    elif ability_id == "zone_shield":
                        current_player.points -= cfg["cost"]
                        current_player.zone_shield_until = now + cfg["duration"]
                        current_player.cooldowns[ability_id] = now + cfg["cooldown"]
                        current_player.abilities_used += 1
                        await send_json(ws, {"type": "toast", "message": "🛡️ Scudo Zona attivo per 30s!"})

                    elif ability_id == "fog":
                        current_player.points -= cfg["cost"]
                        current_room.fog_until = max(current_room.fog_until, now + cfg["duration"])
                        current_player.cooldowns[ability_id] = now + cfg["cooldown"]
                        current_player.abilities_used += 1
                        current_room.add_event(f"🌫️ NEBBIA DI GUERRA! La mappa dei cercatori è oscurata per {cfg['duration']}s!", "ability")
                        if current_player.lat is not None and current_player.lng is not None:
                            off_lat, off_lng = offset_latlng(current_player.lat, current_player.lng, random.uniform(15, 45), random.uniform(0, 2 * math.pi))
                            current_room.clues.append({
                                "id": str(uuid.uuid4())[:8],
                                "lat": off_lat,
                                "lng": off_lng,
                                "radius": 90,
                                "label": "✨ Impronta (Nebbia)",
                                "expires_at": now + 25,
                            })

                    elif ability_id == "scan":
                        if current_room.fog_until > now:
                            await send_json(ws, {"type": "toast", "message": "🌫️ Impossibile usare l'Impulso durante la Nebbia di Guerra!"})
                            continue
                        current_player.cooldowns[ability_id] = now + cfg["cooldown"]
                        current_player.abilities_used += 1
                        updated = 0
                        for p in current_room.players.values():
                            if p.role == "hider" and not p.caught and p.lat is not None and p.ghost_until <= now:
                                p.ping_lat = p.lat
                                p.ping_lng = p.lng
                                p.ping_at = now
                                updated += 1
                        current_room.add_event(f"🔎 {current_player.name} ha lanciato un Impulso Cercatore!", "warn")
                        await send_json(ws, {"type": "toast", "message": f"🔎 Ping aggiornato per {updated} nascondini!"})

                    elif ability_id == "siren":
                        target_id = data.get("target_id")
                        target = current_room.players.get(target_id)
                        if not target or target.id == current_player.id or target.caught:
                            await send_json(ws, {"type": "error", "message": "Seleziona un giocatore valido per la sirena!"})
                            continue
                        if target.ws is None or target.ws.closed:
                            await send_json(ws, {"type": "error", "message": f"{target.name} è momentaneamente disconnesso: punti non spesi!"})
                            continue
                        current_player.points -= cfg["cost"]
                        current_player.cooldowns[ability_id] = now + cfg["cooldown"]
                        current_player.abilities_used += 1
                        current_room.add_event(
                            f"🔊 SIRENA! {current_player.name} ha fatto suonare l'allarme sul telefono di {target.name}!",
                            "danger",
                        )
                        await send_json(target.ws, {
                            "type": "siren",
                            "from_name": current_player.name,
                            "duration": cfg["duration"],
                        })
                        await send_json(ws, {"type": "toast", "message": f"🔊 Sirena attivata su {target.name}!"})
                        if current_player.lat is not None and current_player.lng is not None:
                            off_lat, off_lng = offset_latlng(current_player.lat, current_player.lng, random.uniform(15, 45), random.uniform(0, 2 * math.pi))
                            current_room.clues.append({
                                "id": str(uuid.uuid4())[:8],
                                "lat": off_lat,
                                "lng": off_lng,
                                "radius": 90,
                                "label": "✨ Impronta (Sirena)",
                                "expires_at": now + 20,
                            })

                    await broadcast_room(current_room)

                elif action == "gift_points" and current_room and current_player:
                    if current_room.phase != "playing" or current_room.paused or current_player.role != "hider" or current_player.caught:
                        continue
                    target_id = data.get("target_id")
                    amount = int(data.get("amount") or 50)
                    if amount <= 0 or amount > 500:
                        continue
                    target = current_room.players.get(target_id)
                    if not target or target.id == current_player.id or target.role != "hider" or target.caught:
                        await send_json(ws, {"type": "error", "message": "Puoi regalare punti solo a un altro nascondino attivo!"})
                        continue
                    if current_player.points < amount:
                        await send_json(ws, {"type": "error", "message": f"Ti servono almeno {amount} punti!"})
                        continue
                    current_player.points -= amount
                    target.points += amount
                    current_room.add_event(f"🤝 {current_player.name} ha regalato {amount} pt a {target.name}!", "quest")
                    if target.ws is not None and not target.ws.closed:
                        await send_json(target.ws, {"type": "toast", "message": f"🎁 {current_player.name} ti ha regalato +{amount} pt!"})
                    await broadcast_room(current_room)

                elif action == "send_quick_msg" and current_room and current_player:
                    if not current_room.settings.enable_quick_chat:
                        continue
                    now = time.time()
                    if (now - current_player.last_msg_at) < 1.5:
                        continue
                    text = (data.get("text") or "").strip()
                    if text not in QUICK_MESSAGES:
                        continue
                    current_player.last_msg_at = now
                    current_room.add_event(f"💬 {current_player.name}: {text}", "info")
                    await broadcast_room(current_room)

                elif action == "catch_player" and current_room and current_player:
                    if current_room.phase not in ("hiding", "playing") or current_room.paused:
                        continue
                    target_id = data.get("target_id")
                    target = current_room.players.get(target_id)
                    if not target or target.role != "hider" or target.caught:
                        continue
                    # Seeker, Host, or the Hider themselves can confirm catch
                    if current_player.role == "seeker" or current_player.is_host or current_player.id == target.id:
                        if current_player.role == "seeker" and current_player.id != target.id:
                            current_player.catches += 1
                        if current_room.settings.enable_infection:
                            target.role = "seeker"
                            target.caught = False
                            current_room.add_event(f"🧟 INFEZIONE! {target.name} è stato preso ed è ora un CERCATORE!", "danger")
                        else:
                            target.caught = True
                            current_room.add_event(f"🚨 {target.name} è stato CATTURATO!", "danger")
                        # Clear old hider active effects, decoy, and cooldowns upon capture/infection
                        target.ghost_until = 0.0
                        target.revealed_until = 0.0
                        target.radar_until = 0.0
                        target.turbo_until = 0.0
                        target.zone_shield_until = 0.0
                        target.decoy_until = 0.0
                        target.decoy_lat = None
                        target.decoy_lng = None
                        target.cooldowns = {}
                        check_victory(current_room)
                        await broadcast_room(current_room)
            except (ValueError, TypeError, KeyError):
                continue

    except Exception:
        pass
    finally:
        # Only mark disconnected if THIS socket is still the active one (prevents reconnect race!)
        if current_room and current_player and current_player.ws is ws:
            current_player.connected = False
            current_player.ws = None
            await broadcast_room(current_room)

    return ws


async def index_handler(request: web.Request) -> web.FileResponse:
    return web.FileResponse(STATIC_DIR / "index.html")


async def on_startup(app: web.Application):
    app["game_loop"] = asyncio.create_task(game_loop())


async def on_cleanup(app: web.Application):
    app["game_loop"].cancel()


def create_app() -> web.Application:
    app = web.Application()
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    app.router.add_get("/", index_handler)
    app.router.add_get("/ws", ws_handler)
    app.router.add_static("/static/", path=STATIC_DIR, name="static")
    return app


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8080))
    print(f"=== Nascondino Arsego Server ===")
    print(f"Apri nel browser: http://localhost:{port}")
    web.run_app(create_app(), host="0.0.0.0", port=port)
