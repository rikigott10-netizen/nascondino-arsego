const ARSEGO_COORDS = [45.5401, 11.8781];

function safeStorageGet(store, key) {
  try { return store.getItem(key); } catch (_) { return null; }
}
function safeStorageSet(store, key, val) {
  try { store.setItem(key, val); } catch (_) {}
}
function safeStorageRemove(store, key) {
  try { store.removeItem(key); } catch (_) {}
}

const state = {
  ws: null,
  reconnectTimer: null,
  playerId: safeStorageGet(localStorage, "na_player_id") || null,
  roomCode: safeStorageGet(localStorage, "na_room_code") || safeStorageGet(sessionStorage, "na_room_code") || null,
  playerName: safeStorageGet(localStorage, "na_player_name") || "",
  autoRejoining: false,
  gameState: null,
  serverOffset: 0,
  lastTimerSig: "",
  activeTab: "map",
  renderedTab: null,
  renderedSettingsKey: null,
  drawerPressed: false,
  drawerNeedsRefresh: false,
  lastDrawerHtml: "",
  isSatellite: true,
  soundEnabled: safeStorageGet(localStorage, "na_sound") !== "0",
  audioCtx: null,
  seenEventIds: new Set(),
  eventsInitialized: false,

  // Map layers
  map: null,
  osmLayer: null,
  satLayer: null,
  zoneCircle: null,
  zoneLat: ARSEGO_COORDS[0],
  zoneLng: ARSEGO_COORDS[1],
  zoneRadius: 350,
  lastZoneCenterKey: null,
  zoneCenterMarker: null,
  playerMarkers: {},
  decoyMarkers: {},
  clueMarkers: {},
  trailLayers: [],
  showingTrails: false,
  dropMarker: null,
  selfAccuracyCircle: null,
  selfAccRadius: 0,
  selfHeadingMarker: null,
  selfHeadingConeEl: null,
  headingRafPending: false,
  headingDeg: null,
  hasAbsoluteHeading: false,
  lastCompassAt: 0,
  compassFallbackTimer: null,
  allowRelativeCompass: false,
  compassStarted: false,
  compassNeedsIosPrompt: false,
  compassPromptBusy: false,

  // GPS state
  watchId: null,
  rawLat: null,
  rawLng: null,
  smoothedLat: null,
  smoothedLng: null,
  accuracy: null,
  lastGoodFixAt: 0,
  lastSentAt: 0,
  wakeLock: null,
};

// DOM helpers
const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add("hidden"), 3000);
}

// Build a real PCM WAV Blob siren so iPhone routes it via the media channel (bypasses silent switch on iOS 17+!)
function createSirenWavUrl(durationSec = 4) {
  const sampleRate = 22050;
  const numSamples = sampleRate * durationSec;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, numSamples * 2, true);

  let phase = 0;
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    // Loud police/trap sweep alternating between 780Hz and 1380Hz
    const freq = 1080 + 300 * Math.sin(2 * Math.PI * 2.2 * t);
    phase += (2 * Math.PI * freq) / sampleRate;
    // Slight harmonic richness so it cuts through outdoors
    const sample = Math.max(-1, Math.min(1, 0.78 * Math.sin(phase) + 0.22 * Math.sin(phase * 2)));
    view.setInt16(44 + i * 2, sample * 32767, true);
  }
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

let sirenAudioUrl = null;
function getSirenAudioUrl() {
  if (!sirenAudioUrl) sirenAudioUrl = createSirenWavUrl(4);
  return sirenAudioUrl;
}

// Tiny 0.05s completely silent WAV used only to unlock the iOS media channel on first tap
let silentUnlockDone = false;
function unlockSilentMediaChannel() {
  if (silentUnlockDone) return;
  silentUnlockDone = true;
  try {
    const buffer = new ArrayBuffer(44 + 2200); // ~0.05s of pure silence (all zeros)
    const view = new DataView(buffer);
    const writeStr = (off, s) => {
      for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + 2200, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 22050, true);
    view.setUint32(28, 44100, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, 2200, true);
    const silentEl = new Audio(URL.createObjectURL(new Blob([buffer], { type: "audio/wav" })));
    silentEl.playsInline = true;
    const p = silentEl.play();
    if (p && p.catch) p.catch(() => {});
  } catch (_) {}
}

// Web Audio & Vibration Alerts (unlocked on first user interaction)
function unlockAudio() {
  try {
    // iOS 17+ Safari: treat audio as media playback so it plays even with silent switch ON (if volume is up)
    if (navigator.audioSession && navigator.audioSession.type !== "playback") {
      navigator.audioSession.type = "playback";
    }
  } catch (_) {}
  try {
    if (!state.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) state.audioCtx = new AC();
    }
    if (state.audioCtx && state.audioCtx.state === "suspended") {
      state.audioCtx.resume().catch(() => {});
    }
  } catch (_) {}
  unlockSilentMediaChannel();
}

function playSirenBlast(fromName, durationSec = 4) {
  unlockAudio();
  showToast(`🚨 SIRENA ATTIVATA DA ${fromName || "qualcuno"}!`);
  try {
    if ("vibrate" in navigator) navigator.vibrate([400, 120, 400, 120, 400, 120, 600]);
  } catch (_) {}

  // Primary: HTMLAudioElement WAV (created & played ONLY when siren is triggered!)
  try {
    const el = new Audio(getSirenAudioUrl());
    el.playsInline = true;
    el.volume = 1.0;
    const p = el.play();
    if (p && p.catch) {
      p.catch(() => fallbackWebAudioSiren(durationSec));
    }
    return;
  } catch (_) {}
  fallbackWebAudioSiren(durationSec);
}

function fallbackWebAudioSiren(durationSec = 4) {
  try {
    if (!state.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) state.audioCtx = new AC();
    }
    const ctx = state.audioCtx;
    if (!ctx) return;
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sawtooth";
    gain.gain.setValueAtTime(0.75, ctx.currentTime);
    const steps = Math.max(4, durationSec * 4);
    for (let i = 0; i < steps; i++) {
      osc.frequency.setValueAtTime(i % 2 === 0 ? 880 : 1320, ctx.currentTime + i * 0.25);
    }
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + durationSec);
  } catch (_) {}
}

document.addEventListener("pointerdown", unlockAudio, { once: true });

function playTone(freqs, duration = 0.14, type = "sine", vol = 0.18) {
  if (!state.soundEnabled) return;
  try {
    unlockAudio();
    const ctx = state.audioCtx;
    if (!ctx) return;
    let start = ctx.currentTime;
    for (const f of freqs) {
      if (ctx.state === "suspended") {
        ctx.resume().catch(() => {});
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(f, start);
      gain.gain.setValueAtTime(vol, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + duration);
      start += duration * 0.9;
    }
  } catch (_) {}
}

function vibrate(pattern) {
  if (!state.soundEnabled) return;
  try {
    if ("vibrate" in navigator) navigator.vibrate(pattern);
  } catch (_) {}
}

function triggerEventFeedback(ev) {
  if (!ev) return;
  const text = (ev.text || "").toUpperCase();
  if (ev.kind === "danger") {
    playTone([620, 440, 620, 440], 0.14, "square", 0.12);
    vibrate([220, 100, 220, 100, 300]);
  } else if (ev.kind === "warn") {
    playTone([520, 520, 660], 0.16, "triangle", 0.18);
    vibrate([180, 90, 180]);
  } else if (ev.kind === "alert" || text.includes("PARTITI") || text.includes("INIZIATA")) {
    playTone([440, 554, 659], 0.16, "sine", 0.18);
    vibrate([150, 80, 250]);
  } else if (ev.kind === "win") {
    playTone([523, 659, 784, 1046], 0.18, "triangle", 0.2);
    vibrate([200, 80, 200, 80, 400]);
  } else if (ev.kind === "quest") {
    playTone([659, 880], 0.12, "sine", 0.14);
    vibrate([100, 60, 100]);
  } else if (ev.kind === "ability") {
    playTone([392, 523], 0.12, "sine", 0.12);
    vibrate([90]);
  }
}

function formatTimer(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bearingText(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const dLng = toRad(lng2 - lng1);
  const y = Math.sin(dLng) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLng);
  const brng = (toDeg(Math.atan2(y, x)) + 360) % 360;
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return dirs[Math.round(brng / 45) % 8];
}

// WebSocket Connection
function connectWS(onOpenCallback) {
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    if (onOpenCallback) onOpenCallback();
    return;
  }
  if (state.ws && state.ws.readyState === WebSocket.CONNECTING) {
    const oldWs = state.ws;
    state.ws = null;
    try { oldWs.close(); } catch (_) {}
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => {
    if (state.ws !== ws) return;
    if (onOpenCallback) onOpenCallback();
  };

  ws.onmessage = (ev) => {
    if (state.ws !== ws) return;
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch (_) {
      return;
    }
    if (data.type === "error") {
      if (data.message && data.message.includes("non trovata")) {
        const wasInRoom = $("game-screen").classList.contains("active");
        const wasAutoRejoining = state.autoRejoining;
        resetRoomUIState(true);
        if (wasAutoRejoining) {
          $("room-code-input").value = "";
        }
        $("game-screen").classList.remove("active");
        $("auth-screen").classList.add("active");
        if (!wasInRoom) {
          showAuthError(data.message);
        } else {
          showToast("🔄 Stanza scaduta o server riavviato: creane una nuova!");
        }
      } else {
        if ($("auth-screen").classList.contains("active")) {
          showAuthError(data.message);
        }
        showToast(data.message);
      }
    } else if (data.type === "left") {
      if ($("game-screen").classList.contains("active")) {
        resetRoomUIState(true);
        $("game-screen").classList.remove("active");
        $("auth-screen").classList.add("active");
      }
    } else if (data.type === "toast") {
      showToast(data.message);
    } else if (data.type === "siren") {
      playSirenBlast(data.from_name, data.duration || 4);
    } else if (data.type === "joined") {
      const isNewRoom = state.roomCode !== data.room_code;
      state.autoRejoining = false;
      if (isNewRoom) {
        resetRoomUIState(false);
      }
      state.roomCode = data.room_code;
      state.playerId = data.player_id;
      $("auth-error").classList.add("hidden");
      safeStorageSet(localStorage, "na_player_id", data.player_id);
      safeStorageSet(localStorage, "na_room_code", data.room_code);
      safeStorageSet(sessionStorage, "na_room_code", data.room_code);
      enterGameScreen();
    } else if (data.type === "state") {
      if (typeof data.server_time === "number") {
        const sample = data.server_time - Date.now() / 1000;
        // Smooth offset after first sync to prevent clock jump
        state.serverOffset = state.gameState ? state.serverOffset * 0.7 + sample * 0.3 : sample;
      }
      state.gameState = data;
      renderGameState();
      updateTimers();
    }
  };

  ws.onclose = () => {
    // Ignore close events from superseded sockets (prevents duplicate reconnect loops on flaky 4G!)
    if (state.ws !== ws) return;
    state.ws = null;
    if (state.roomCode) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = setTimeout(() => {
        connectWS(() => {
          sendWS({
            action: "join_room",
            code: state.roomCode,
            name: state.playerName || "Giocatore",
            player_id: state.playerId,
          });
        });
      }, 2000);
    }
  };
}

function sendWS(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function showAuthError(msg) {
  const box = $("auth-error");
  box.textContent = msg;
  box.classList.remove("hidden");
}

function resetRoomUIState(leavingFully) {
  state.gameState = null;
  state.lastZoneCenterKey = null;
  state.lastTimerSig = "";
  state.seenEventIds.clear();
  state.eventsInitialized = false;
  state.renderedTab = null;
  state.renderedSettingsKey = null;
  state.lastDrawerHtml = "";
  state.activeTab = "map";
  state.nearestSeekerDist = Infinity;
  $("drawer").classList.add("hidden");
  $("end-banner").classList.add("hidden");
  $("btn-show-end-banner")?.classList.add("hidden");
  $("pocket-overlay")?.classList.add("hidden");
  $("target-modal")?.classList.add("hidden");
  $("invite-modal")?.classList.add("hidden");
  $("fog-overlay")?.classList.add("hidden");
  $("pause-banner")?.classList.add("hidden");
  $("out-of-zone-banner")?.classList.add("hidden");
  $("safe-compass")?.classList.add("hidden");
  $("proximity-alert")?.classList.add("hidden");
  $("active-effects-bar")?.classList.add("hidden");
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
  document.querySelector('.nav-btn[data-tab="map"]')?.classList.add("active");
  clearReplayTrails();
  if (state.map) {
    for (const dict of [state.playerMarkers, state.decoyMarkers, state.clueMarkers]) {
      for (const id of Object.keys(dict)) {
        state.map.removeLayer(dict[id]);
        delete dict[id];
      }
    }
    if (state.dropMarker) {
      state.map.removeLayer(state.dropMarker);
      state.dropMarker = null;
    }
    if (state.zoneCenterMarker && state.map.hasLayer(state.zoneCenterMarker)) {
      state.map.removeLayer(state.zoneCenterMarker);
    }
  }
  if (leavingFully) {
    state.autoRejoining = false;
    state.roomCode = null;
    safeStorageRemove(localStorage, "na_room_code");
    safeStorageRemove(sessionStorage, "na_room_code");
    if (state.watchId !== null) {
      navigator.geolocation?.clearWatch(state.watchId);
      state.watchId = null;
    }
    if (state.wakeLock) {
      state.wakeLock.release?.().catch(() => {});
      state.wakeLock = null;
    }
  }
}

function leaveRoom() {
  const phase = state.gameState?.room?.phase;
  if (phase === "hiding" || phase === "playing") {
    if (!confirm("La partita è in corso! Vuoi uscire davvero dalla stanza?")) return;
  }
  sendWS({ action: "leave_room" });
  resetRoomUIState(true);
  $("room-code-input").value = "";
  $("auth-error").classList.add("hidden");
  if (location.search.includes("code=")) {
    try { history.replaceState(null, "", location.pathname); } catch (_) {}
  }
  $("game-screen").classList.remove("active");
  $("auth-screen").classList.add("active");
  showToast("👋 Sei uscito dalla stanza.");
}
window.leaveRoom = leaveRoom;

// Auth Screen Events
$("player-name").value = state.playerName;

// Pre-fill room code from invite link (?code=XXXXXX), or auto-rejoin last saved room
const urlCode = new URLSearchParams(location.search).get("code");
if (urlCode) {
  $("room-code-input").value = urlCode.trim().toUpperCase();
  if (state.playerName) {
    setTimeout(() => showToast(`Codice ${urlCode.trim().toUpperCase()} pronto! Clicca Entra.`), 400);
  } else {
    $("player-name").focus();
    setTimeout(() => showToast(`Inserisci il tuo nome e clicca Entra per unirti!`), 400);
  }
} else if (state.roomCode && state.playerName) {
  state.autoRejoining = true;
  $("room-code-input").value = state.roomCode;
  connectWS(() => {
    sendWS({
      action: "join_room",
      code: state.roomCode,
      name: state.playerName,
      player_id: state.playerId,
    });
  });
}

function lockAuthButtonsTemporarily() {
  const c = $("btn-create-room");
  const j = $("btn-join-room");
  if (c) c.disabled = true;
  if (j) j.disabled = true;
  setTimeout(() => {
    if (c) c.disabled = false;
    if (j) j.disabled = false;
  }, 1500);
}

$("player-name").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    if ($("room-code-input").value.trim()) $("btn-join-room").click();
    else $("btn-create-room").click();
  }
});

$("room-code-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("btn-join-room").click();
  }
});

$("btn-create-room").addEventListener("click", () => {
  const name = $("player-name").value.trim();
  if (!name) return showAuthError("Inserisci il tuo nome prima di continuare.");
  state.playerName = name;
  safeStorageSet(localStorage, "na_player_name", name);
  $("auth-error").classList.add("hidden");
  startCompass(true);
  lockAuthButtonsTemporarily();
  connectWS(() => {
    sendWS({ action: "create_room", name, player_id: state.playerId });
  });
});

$("btn-join-room").addEventListener("click", () => {
  const name = $("player-name").value.trim();
  const code = $("room-code-input").value.trim().toUpperCase();
  if (!name) return showAuthError("Inserisci il tuo nome.");
  if (!code) return showAuthError("Inserisci il codice della stanza.");
  state.playerName = name;
  safeStorageSet(localStorage, "na_player_name", name);
  $("auth-error").classList.add("hidden");
  startCompass(true);
  lockAuthButtonsTemporarily();
  connectWS(() => {
    sendWS({ action: "join_room", code, name, player_id: state.playerId });
  });
});

// Enter Game Screen
function enterGameScreen() {
  $("auth-screen").classList.remove("active");
  $("game-screen").classList.add("active");
  requestAnimationFrame(() => {
    initMap();
    if (state.gameState) {
      renderGameState();
      updateTimers();
    }
    startGPS();
    requestWakeLock();
  });
}

async function requestWakeLock() {
  try {
    if ("wakeLock" in navigator) {
      state.wakeLock = await navigator.wakeLock.request("screen");
      state.wakeLock.addEventListener("release", () => {
        state.wakeLock = null;
      });
    }
  } catch (_) {}
}

// Re-acquire WakeLock automatically whenever the user returns from Instagram/calls
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && $("game-screen").classList.contains("active")) {
    requestWakeLock();
  }
});

// Exact Web Mercator diameter in CSS pixels for a geographic radius (in meters)
function radiusMetersToDiameterPx(lat, radiusM, zoom) {
  const metersPerPx = (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
  return Math.max(4, (radiusM * 2) / metersPerPx);
}

function updateGeoCircleMarker(marker, lat, lng, radiusM, className, zoomOverride, skipMove = false) {
  if (!state.map || !marker) return;
  const zoom = typeof zoomOverride === "number" ? zoomOverride : state.map.getZoom();
  const d = radiusMetersToDiameterPx(lat, radiusM, zoom);
  if (!skipMove) marker.setLatLng([lat, lng]);
  const el = marker.getElement();
  const ring = el ? el.querySelector(".geo-circle-ring") : null;
  if (ring) {
    ring.style.width = `${d}px`;
    ring.style.height = `${d}px`;
  } else {
    marker.setIcon(
      L.divIcon({
        className: "geo-circle-marker",
        html: `<div class="geo-circle-ring ${className}" style="width:${d}px;height:${d}px;"></div>`,
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      })
    );
  }
}

function syncAllGeoCircles(zoomOverride, skipMove = false) {
  if (state.zoneCircle) {
    updateGeoCircleMarker(state.zoneCircle, state.zoneLat, state.zoneLng, state.zoneRadius, "safe-zone", zoomOverride, skipMove);
  }
  if (state.selfAccuracyCircle && state.smoothedLat !== null && state.selfAccRadius > 0) {
    updateGeoCircleMarker(state.selfAccuracyCircle, state.smoothedLat, state.smoothedLng, state.selfAccRadius, "accuracy", zoomOverride, skipMove);
  }
  const clues = state.gameState?.room?.clues || [];
  for (const c of clues) {
    if (state.clueMarkers[c.id]) {
      updateGeoCircleMarker(state.clueMarkers[c.id], c.lat, c.lng, c.radius, "clue", zoomOverride, skipMove);
    }
  }
}

// Initialize Leaflet Map centered on Arsego
function initMap() {
  if (state.map) return;
  const map = L.map("map", {
    zoomControl: false,
    attributionControl: false,
    maxZoom: 22,
    dragging: true,
    inertia: true,
    touchZoom: true,
    scrollWheelZoom: true,
    doubleClickZoom: true,
    boxZoom: true,
    bounceAtZoomLimits: false,
    rotate: true,
    touchRotate: true,
    shiftKeyRotate: true,
    rotateControl: false,
    bearing: 0,
  }).setView(ARSEGO_COORDS, 16);

  map.dragging.enable();
  map.touchZoom.enable();

  // Ensure Leaflet recalculates container size properly on iOS Safari
  setTimeout(() => {
    map.invalidateSize();
    map.dragging.enable();
    syncAllGeoCircles();
  }, 250);
  window.addEventListener("resize", () => {
    map.invalidateSize();
    syncAllGeoCircles();
  });
  window.addEventListener("orientationchange", () => {
    setTimeout(() => {
      map.invalidateSize();
      syncAllGeoCircles();
    }, 200);
  });

  state.osmLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxNativeZoom: 19,
    maxZoom: 22,
  });

  state.satLayer = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    { maxNativeZoom: 18, maxZoom: 22 }
  ).addTo(map);

  // Safe zone circle as a marker inside _norotatePane -> ZERO glitch with leaflet-rotate!
  const initDiam = radiusMetersToDiameterPx(state.zoneLat, state.zoneRadius, 16);
  state.zoneCircle = L.marker([state.zoneLat, state.zoneLng], {
    interactive: false,
    keyboard: false,
    zIndexOffset: -1000,
    icon: L.divIcon({
      className: "geo-circle-marker",
      html: `<div class="geo-circle-ring safe-zone" style="width:${initDiam}px;height:${initDiam}px;"></div>`,
      iconSize: [0, 0],
      iconAnchor: [0, 0],
    }),
  }).addTo(map);

  // Keep circle diameter & heading beam locked on every zoom/rotate/view change
  map.on("zoom zoomend viewreset", () => {
    syncAllGeoCircles(undefined, true);
    updateHeadingCone(false);
  });
  map.on("rotate", () => updateHeadingCone(false));
  map.on("zoomanim", (e) => syncAllGeoCircles(e.zoom, true));

  state.zoneCenterMarker = L.marker(ARSEGO_COORDS, {
    draggable: true,
    icon: L.divIcon({
      className: "zone-center-ico",
      html: `<div style="width:22px;height:22px;border-radius:50%;background:#3b82f6;border:3px solid #fff;box-shadow:0 0 12px #3b82f6;"></div>`,
      iconSize: [22, 22],
      iconAnchor: [11, 11],
    }),
  });

  state.zoneCenterMarker.on("dragend", () => {
    const pos = state.zoneCenterMarker.getLatLng();
    sendWS({ action: "update_settings", center_lat: pos.lat, center_lng: pos.lng });
  });

  state.map = map;
}

// Compass / Look-Direction Beam (real-time 60fps, iOS Safari + Android Chrome/Firefox + GPS fallback)
function getScreenOrientationDeg() {
  if (screen.orientation && typeof screen.orientation.angle === "number") {
    return screen.orientation.angle;
  }
  return typeof window.orientation === "number" ? window.orientation : 0;
}

// Build crisp WebKit-safe inline SVG heading beam (pointing straight North at 0deg)
const HEADING_CONE_SVG = `<svg viewBox="-75 -75 150 150" width="150" height="150" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <radialGradient id="hcGrad" cx="0" cy="0" r="68" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.95"/>
      <stop offset="22%" stop-color="#38bdf8" stop-opacity="0.9"/>
      <stop offset="62%" stop-color="#38bdf8" stop-opacity="0.48"/>
      <stop offset="100%" stop-color="#38bdf8" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <path d="M 0 0 L -31.9 -60.1 A 68 68 0 0 1 31.9 -60.1 Z" fill="url(#hcGrad)"/>
  <line x1="0" y1="-8" x2="0" y2="-56" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-opacity="0.72"/>
</svg>`;

// Exact W3C 3D rotation matrix compass heading (works flat, tilted, upright, portrait & landscape!)
function computeHeadingFromEuler(alphaDeg, betaDeg, gammaDeg, screenAngleDeg) {
  if (!Number.isFinite(alphaDeg) || !Number.isFinite(betaDeg) || !Number.isFinite(gammaDeg)) {
    return null;
  }
  const toRad = Math.PI / 180;
  const a = alphaDeg * toRad;
  const b = betaDeg * toRad;
  const g = gammaDeg * toRad;
  const sa = (screenAngleDeg || 0) * toRad;
  const cA = Math.cos(a), sA = Math.sin(a);
  const cB = Math.cos(b), sB = Math.sin(b);
  const cG = Math.cos(g), sG = Math.sin(g);
  const ux = Math.sin(sa), uy = Math.cos(sa);

  // Screen-top edge vector in horizontal world plane (East=tx, North=ty)
  const tx = ux * (cA * cG - sA * sB * sG) + uy * (-sA * cB);
  const ty = ux * (sA * cG + cA * sB * sG) + uy * (cA * cB);
  let hx, hy;
  if (Math.hypot(tx, ty) >= 0.35) {
    hx = tx;
    hy = ty;
  } else {
    // Phone held upright vertically -> use back camera (-Z) facing forward
    hx = -cA * sG - sA * sB * cG;
    hy = -sA * sG + cA * sB * cG;
  }
  if (Math.hypot(hx, hy) < 0.15) return null;
  return ((Math.atan2(hx, hy) * 180) / Math.PI + 360) % 360;
}

function formatStaleAge(sec) {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${s}s fa`;
  return `${Math.floor(s / 60)}m fa`;
}

function applyHeadingSample(rawDeg, fromCompass = false) {
  if (!Number.isFinite(rawDeg)) return;
  const norm = ((rawDeg % 360) + 360) % 360;
  if (fromCompass) {
    state.lastCompassAt = Date.now();
    $("btn-enable-compass")?.classList.add("hidden");
  }
  if (state.headingDeg === null) {
    state.headingDeg = norm;
  } else {
    // Shortest circular delta across 359° <-> 0° boundary
    let diff = norm - state.headingDeg;
    if (diff > 180) diff -= 360;
    if (diff < -180) diff += 360;
    if (Math.abs(diff) < 0.5) return;
    // Silky-smooth real-time EMA: 90% converged in ~4 frames (~65ms), kills magnetic spikes
    state.headingDeg = ((state.headingDeg + diff * 0.45) % 360 + 360) % 360;
  }
  scheduleHeadingConePaint();
}

function scheduleHeadingConePaint() {
  if (state.headingRafPending) return;
  state.headingRafPending = true;
  requestAnimationFrame(() => {
    state.headingRafPending = false;
    updateHeadingCone(false);
  });
}

function updateHeadingCone(moveMarker = false) {
  if (!state.map || state.smoothedLat === null || state.smoothedLng === null || state.headingDeg === null) {
    return;
  }
  const bearing = typeof state.map.getBearing === "function" ? state.map.getBearing() : 0;
  const screenDeg = ((state.headingDeg + bearing) % 360 + 360) % 360;

  if (!state.selfHeadingMarker) {
    state.selfHeadingMarker = L.marker([state.smoothedLat, state.smoothedLng], {
      interactive: false,
      keyboard: false,
      zIndexOffset: -500,
      icon: L.divIcon({
        className: "heading-cone-marker",
        html: `<div class="heading-cone" style="transform:translate(-50%,-50%) rotate(${screenDeg.toFixed(1)}deg);">${HEADING_CONE_SVG}</div>`,
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      }),
    }).addTo(state.map);
    const el = state.selfHeadingMarker.getElement();
    state.selfHeadingConeEl = el ? el.querySelector(".heading-cone") : null;
  } else {
    if (moveMarker) {
      state.selfHeadingMarker.setLatLng([state.smoothedLat, state.smoothedLng]);
    }
    if (!state.selfHeadingConeEl || !state.selfHeadingConeEl.isConnected) {
      const el = state.selfHeadingMarker.getElement();
      state.selfHeadingConeEl = el ? el.querySelector(".heading-cone") : null;
    }
    if (state.selfHeadingConeEl) {
      state.selfHeadingConeEl.style.transform = `translate(-50%,-50%) rotate(${screenDeg.toFixed(1)}deg)`;
    }
  }
}

function handleDeviceOrientation(ev) {
  let heading = null;
  if (typeof ev.webkitCompassHeading === "number" && Number.isFinite(ev.webkitCompassHeading)) {
    // iOS Safari true/magnetic compass heading (filter invalid -1 uncalibrated readings)
    if (ev.webkitCompassHeading >= 0 && ev.webkitCompassHeading <= 360) {
      if (!state.hasAbsoluteHeading) {
        state.hasAbsoluteHeading = true;
        state.headingDeg = null;
      }
      heading = ev.webkitCompassHeading;
    }
  } else if (typeof ev.alpha === "number" && Number.isFinite(ev.alpha)) {
    const isAbs = ev.type === "deviceorientationabsolute" || ev.absolute === true;
    if (isAbs || (!state.hasAbsoluteHeading && state.allowRelativeCompass)) {
      if (isAbs && !state.hasAbsoluteHeading) {
        state.hasAbsoluteHeading = true;
        state.headingDeg = null;
        clearTimeout(state.compassFallbackTimer);
      }
      const computed = computeHeadingFromEuler(
        ev.alpha,
        typeof ev.beta === "number" ? ev.beta : 0,
        typeof ev.gamma === "number" ? ev.gamma : 0,
        getScreenOrientationDeg()
      );
      if (computed !== null) heading = computed;
    }
  }
  if (heading !== null) applyHeadingSample(heading, true);
}

function bindCompassListeners() {
  if (state.compassStarted) return;
  state.compassStarted = true;
  if ("ondeviceorientationabsolute" in window) {
    window.addEventListener("deviceorientationabsolute", handleDeviceOrientation, true);
    // Fallback to relative orientation only if device never emits absolute readings after 1.5s
    clearTimeout(state.compassFallbackTimer);
    state.compassFallbackTimer = setTimeout(() => {
      if (!state.hasAbsoluteHeading) {
        state.allowRelativeCompass = true;
      }
    }, 1500);
  } else {
    state.allowRelativeCompass = true;
  }
  window.addEventListener("deviceorientation", handleDeviceOrientation, true);
}

function startCompass(fromUserGesture = false) {
  if (state.compassStarted || state.compassPromptBusy) return;
  if (typeof DeviceOrientationEvent === "undefined") return;

  const btn = $("btn-enable-compass");
  if (typeof DeviceOrientationEvent.requestPermission === "function") {
    // iOS 13+ requires calling requestPermission() inside a direct HTML button click handler
    if (!fromUserGesture) {
      state.compassNeedsIosPrompt = true;
      btn?.classList.remove("hidden");
      return;
    }
    state.compassPromptBusy = true;
    DeviceOrientationEvent.requestPermission()
      .then((res) => {
        if (res === "granted") {
          state.compassNeedsIosPrompt = false;
          btn?.classList.add("hidden");
          bindCompassListeners();
          showToast("🧭 Bussola in tempo reale attiva!");
          setTimeout(() => {
            if (!state.lastCompassAt && $("game-screen").classList.contains("active")) {
              showToast("⚠️ Nessun dato bussola: controlla Risparmio Energetico o Safari → Movimento.");
            }
          }, 2500);
        } else {
          state.compassNeedsIosPrompt = true;
          if (btn) {
            btn.textContent = "🧭 Bussola bloccata (tocca per info)";
            btn.classList.remove("hidden");
          }
          showToast("⚠️ Consenti 'Movimento e orientamento' nelle impostazioni Safari per la bussola!");
        }
      })
      .catch(() => {
        state.compassNeedsIosPrompt = true;
        btn?.classList.remove("hidden");
      })
      .finally(() => {
        state.compassPromptBusy = false;
      });
  } else {
    // Android / Desktop browsers that do not require permission prompt
    btn?.classList.add("hidden");
    bindCompassListeners();
  }
}

// High-Accuracy GPS with Anti-Jitter & Step Counting
function startGPS() {
  startCompass(false);
  if (!navigator.geolocation) {
    $("gps-acc-text").textContent = "No GPS";
    return;
  }
  if (state.watchId !== null) return;

  state.watchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, accuracy, heading, speed } = pos.coords;
      processLocationFix(latitude, longitude, accuracy);
      // Fallback GPS heading ONLY if moving briskly outdoors with good GPS and no recent compass data
      const compassStale = Date.now() - state.lastCompassAt > 3000;
      if (
        compassStale &&
        typeof heading === "number" &&
        Number.isFinite(heading) &&
        (speed || 0) >= 1.2 &&
        (accuracy || 999) <= 20
      ) {
        applyHeadingSample(heading, false);
      }
    },
    (err) => {
      const msg = err && err.code === 1 ? "Permesso GPS" : err && err.code === 3 ? "Timeout GPS" : "Segnale GPS...";
      $("gps-acc-text").textContent = msg;
      $("hud-gps-badge").className = "pill pill-gps bad";
      console.warn("GPS error:", err.message);
    },
    {
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: 10000,
    }
  );
}

function processLocationFix(lat, lng, accuracy) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return;
  }
  const now = Date.now();
  const acc = Number.isFinite(accuracy) && accuracy > 0 ? accuracy : 10;

  // Reject noisy spikes if we already have a recent good fix
  if (state.smoothedLat !== null && acc > 60 && now - state.lastGoodFixAt < 15000) {
    return;
  }

  state.rawLat = lat;
  state.rawLng = lng;
  state.accuracy = Math.round(acc);
  state.lastGoodFixAt = now;

  // Accuracy-weighted EMA smoothing
  if (state.smoothedLat === null) {
    state.smoothedLat = lat;
    state.smoothedLng = lng;
  } else {
    const alpha = Math.min(0.85, Math.max(0.2, 15 / Math.max(acc, 8)));
    state.smoothedLat = state.smoothedLat * (1 - alpha) + lat * alpha;
    state.smoothedLng = state.smoothedLng * (1 - alpha) + lng * alpha;
  }

  // Update GPS badge
  const badge = $("hud-gps-badge");
  $("gps-acc-text").textContent = `±${state.accuracy}m`;
  badge.className = `pill pill-gps ${acc <= 15 ? "ok" : acc <= 35 ? "warn" : "bad"}`;

  // Update heading cone position when GPS moves
  updateHeadingCone(true);

  // Accuracy circle on map (marker in _norotatePane -> ZERO glitch with leaflet-rotate!)
  state.selfAccRadius = acc;
  if (state.map) {
    if (!state.selfAccuracyCircle) {
      const accDiam = radiusMetersToDiameterPx(state.smoothedLat, acc, state.map.getZoom());
      state.selfAccuracyCircle = L.marker([state.smoothedLat, state.smoothedLng], {
        interactive: false,
        keyboard: false,
        zIndexOffset: -900,
        icon: L.divIcon({
          className: "geo-circle-marker",
          html: `<div class="geo-circle-ring accuracy" style="width:${accDiam}px;height:${accDiam}px;"></div>`,
          iconSize: [0, 0],
          iconAnchor: [0, 0],
        }),
      }).addTo(state.map);
    } else {
      updateGeoCircleMarker(state.selfAccuracyCircle, state.smoothedLat, state.smoothedLng, acc, "accuracy");
    }
  }

  // Send to server (throttled to max once every 1.2s; distance/points are verified server-side)
  if (now - state.lastSentAt >= 1200) {
    state.lastSentAt = now;
    sendWS({
      action: "update_location",
      lat: state.smoothedLat,
      lng: state.smoothedLng,
      accuracy: state.accuracy,
    });
  }
}

// Heartbeat location sync every 4s (only while inside a room)
setInterval(() => {
  if (state.roomCode && state.smoothedLat !== null && state.ws && state.ws.readyState === WebSocket.OPEN) {
    sendWS({
      action: "update_location",
      lat: state.smoothedLat,
      lng: state.smoothedLng,
      accuracy: state.accuracy,
    });
  }
}, 4000);

// Render Game State
function renderGameState() {
  const gs = state.gameState;
  if (!gs) return;
  const { room, self, players } = gs;

  $("hud-room-code").textContent = room.code;
  $("hud-points").textContent = self.points;
  $("hud-steps").textContent = self.steps;
  $("zone-radius-val").textContent = Math.round(room.current_radius);

  // Role badge
  const roleBadge = $("hud-role-badge");
  if (self.caught) {
    roleBadge.textContent = "Catturato";
    roleBadge.className = "pill pill-role caught";
  } else if (self.role === "seeker") {
    roleBadge.textContent = "Cercatore";
    roleBadge.className = "pill pill-role seeker";
  } else {
    roleBadge.textContent = "Nascondino";
    roleBadge.className = "pill pill-role hider";
  }

  // Pause banner (with inline Resume / Close Match buttons for host)
  const pauseBanner = $("pause-banner");
  const resumeInline = $("btn-resume-inline");
  const closeMatchInline = $("btn-close-match-inline");
  if (pauseBanner) {
    if (room.paused && (room.phase === "hiding" || room.phase === "playing")) {
      pauseBanner.classList.remove("hidden");
      if (resumeInline) {
        if (self.is_host) resumeInline.classList.remove("hidden");
        else resumeInline.classList.add("hidden");
      }
      if (closeMatchInline) {
        if (self.is_host) closeMatchInline.classList.remove("hidden");
        else closeMatchInline.classList.add("hidden");
      }
    } else {
      pauseBanner.classList.add("hidden");
    }
  }

  // Out of zone banner (respects Scudo Zona!)
  const outBanner = $("out-of-zone-banner");
  if (self.out_of_zone && self.role === "hider" && !self.caught && room.phase === "playing") {
    if (self.zone_shield_remaining > 0) {
      outBanner.textContent = `🛡️ Fuori dalla safe, ma PROTETTO da Scudo Zona (${self.zone_shield_remaining}s)!`;
      outBanner.className = "alert-banner";
      outBanner.style.background = "rgba(59, 130, 246, 0.9)";
      outBanner.style.border = "1px solid #93c5fd";
    } else {
      outBanner.textContent = "🚨 SEI FUORI DALLA SAFE ZONE! I cercatori vedono la tua posizione esatta!";
      outBanner.className = "alert-banner danger";
      outBanner.style.background = "";
      outBanner.style.border = "";
    }
    outBanner.classList.remove("hidden");
  } else {
    outBanner.classList.add("hidden");
  }

  // Active effects bar
  const effBar = $("active-effects-bar");
  const effects = [];
  if (self.ghost_remaining > 0) effects.push(`👻 Oscurato: ${self.ghost_remaining}s`);
  if (self.revealed_remaining > 0) effects.push(`🎯 Sei Rivelato: ${self.revealed_remaining}s`);
  if (self.radar_remaining > 0) effects.push(`📡 Radar Attivo: ${self.radar_remaining}s`);
  if (self.turbo_remaining > 0) effects.push(`⚡ Turbo x2: ${self.turbo_remaining}s`);
  if (self.zone_shield_remaining > 0) effects.push(`🛡️ Scudo Zona: ${self.zone_shield_remaining}s`);
  if (room.fog_remaining > 0) effects.push(`🌫️ Nebbia: ${room.fog_remaining}s`);
  if (effects.length) {
    effBar.innerHTML = effects.map((e) => `<span class="effect-pill">${e}</span>`).join("");
    effBar.classList.remove("hidden");
  } else {
    effBar.classList.add("hidden");
  }

  // Fog of War overlay (seekers only!)
  const fogEl = $("fog-overlay");
  if (fogEl) {
    if (room.phase === "playing" && self.role === "seeker" && room.fog_remaining > 0) {
      $("fog-timer").textContent = room.fog_remaining;
      fogEl.classList.remove("hidden");
    } else {
      fogEl.classList.add("hidden");
    }
  }

  // Proximity Heartbeat check (hiders only during playing)
  const proxEl = $("proximity-alert");
  if (room.phase === "playing" && self.role === "hider" && !self.caught && state.smoothedLat !== null) {
    let nearest = Infinity;
    for (const p of players) {
      if (p.role === "seeker" && p.lat !== null && p.lng !== null) {
        const d = haversineMeters(state.smoothedLat, state.smoothedLng, p.lat, p.lng);
        if (d < nearest) nearest = d;
      }
    }
    state.nearestSeekerDist = nearest;
    if (proxEl) {
      if (nearest <= 45) {
        proxEl.textContent = `💓 PERICOLO! Cercatore a ${Math.round(nearest)}m!`;
        proxEl.classList.remove("hidden");
      } else {
        proxEl.classList.add("hidden");
      }
    }
  } else {
    state.nearestSeekerDist = Infinity;
    if (proxEl) proxEl.classList.add("hidden");
  }

  // Safe zone compass (shows direction + distance when near edge or outside)
  const compassEl = $("safe-compass");
  if (compassEl && room.phase === "playing" && state.smoothedLat !== null && !self.caught) {
    const distToCenter = haversineMeters(
      state.smoothedLat,
      state.smoothedLng,
      room.settings.center_lat,
      room.settings.center_lng
    );
    if (distToCenter > room.current_radius * 0.78) {
      const dir = bearingText(
        state.smoothedLat,
        state.smoothedLng,
        room.settings.center_lat,
        room.settings.center_lng
      );
      const arrowMap = { N: "⬆️", NE: "↗️", E: "➡️", SE: "↘️", S: "⬇️", SW: "↙️", W: "⬅️", NW: "↖️" };
      const distOut = Math.round(Math.max(0, distToCenter - room.current_radius));
      const label = self.out_of_zone
        ? `${arrowMap[dir] || "🧭"} Rientra nella safe: ${distOut}m (${dir})`
        : `${arrowMap[dir] || "🧭"} Centro safe: ${Math.round(distToCenter)}m (${dir})`;
      compassEl.textContent = label;
      compassEl.classList.remove("hidden");
    } else {
      compassEl.classList.add("hidden");
    }
  } else if (compassEl) {
    compassEl.classList.add("hidden");
  }

  // Lobby bar
  if (room.phase === "lobby") {
    $("lobby-bar").classList.remove("hidden");
    if (self.is_host) {
      $("lobby-host-controls").classList.remove("hidden");
      $("lobby-guest-msg").classList.add("hidden");
    } else {
      $("lobby-host-controls").classList.add("hidden");
      $("lobby-guest-msg").classList.remove("hidden");
    }
  } else {
    $("lobby-bar").classList.add("hidden");
  }

  // End banner & optional stats leaderboard (keep hidden while user inspects replay trails)
  if (room.phase === "ended") {
    if (!state.showingTrails) {
      $("end-banner").classList.remove("hidden");
      $("btn-show-end-banner")?.classList.add("hidden");
    } else {
      $("btn-show-end-banner")?.classList.remove("hidden");
    }
    $("end-title").textContent = room.winner === "seekers" ? "🚨 Vincono i Cercatori!" : "🎉 Vincono i Nascondini!";
    $("end-reason").textContent = room.end_reason;
    const statsEl = $("end-stats");
    if (room.stats && room.stats.length) {
      statsEl.innerHTML =
        `<div style="font-weight:800;margin-bottom:6px;text-align:center;">🏆 Classifica MVP</div>` +
        room.stats
          .map(
            (st, idx) => `
          <div class="card card-row" style="padding:8px 10px;margin-bottom:6px;">
            <div>
              <strong>${idx === 0 ? "🥇" : idx === 1 ? "🥈" : idx === 2 ? "🥉" : `#${idx + 1}`} ${escapeHtml(st.name)}</strong>
              <div class="muted">${st.steps}m • ${st.abilities_used} abilità • ${st.catches} catture</div>
            </div>
            <strong>${st.score} pt</strong>
          </div>`
          )
          .join("");
      statsEl.classList.remove("hidden");
    } else {
      statsEl.classList.add("hidden");
    }
    if (self.is_host) $("btn-back-lobby").classList.remove("hidden");
    else $("btn-back-lobby").classList.add("hidden");
    const trailBtn = $("btn-toggle-trails");
    if (trailBtn) {
      if (room.trails && room.trails.length) {
        trailBtn.classList.remove("hidden");
        trailBtn.textContent = state.showingTrails ? "🙈 Nascondi Percorsi" : "🎬 Vedi Percorsi";
      } else {
        trailBtn.classList.add("hidden");
      }
    }
  } else {
    $("end-banner").classList.add("hidden");
    $("btn-show-end-banner")?.classList.add("hidden");
    if (state.showingTrails) clearReplayTrails();
  }

  // Detect new room events for sound + vibration alerts
  const events = room.events || [];
  if (!state.eventsInitialized) {
    events.forEach((ev) => state.seenEventIds.add(ev.id));
    state.eventsInitialized = true;
  } else {
    for (const ev of events) {
      if (!state.seenEventIds.has(ev.id)) {
        state.seenEventIds.add(ev.id);
        triggerEventFeedback(ev);
        if (["danger", "warn", "alert", "win", "quest"].includes(ev.kind)) {
          showToast(ev.text);
        }
      }
    }
  }

  // Update Map Zone & Markers
  updateMapEntities(room, self, players);

  // Refresh open drawer
  if (state.activeTab !== "map") {
    renderDrawerContent();
  }
}

// High-precision local countdown (200ms tick, zero drift/jump)
function updateTimers() {
  const gs = state.gameState;
  if (!gs) return;
  const { room } = gs;
  // Freeze countdown visually while room is paused!
  const estNow = room.paused && room.paused_at ? room.paused_at : Date.now() / 1000 + state.serverOffset;

  let phaseText = "";
  let mainText = "";
  let shrinkText = "";

  if (room.phase === "lobby") {
    phaseText = "LOBBY";
    mainText = `${room.settings.match_duration_min}:00`;
    shrinkText = `${room.settings.shrink_interval_min}:00`;
  } else if (room.phase === "hiding") {
    phaseText = room.paused ? "IN PAUSA" : "NASCONDITI!";
    const rem = Math.ceil(room.settings.hide_time_sec - (estNow - room.phase_started_at));
    mainText = formatTimer(rem);
    shrinkText = "--:--";
  } else if (room.phase === "playing") {
    phaseText = room.paused ? "IN PAUSA" : "IN CORSO";
    mainText = formatTimer(Math.ceil(room.match_ends_at - estNow));
    shrinkText = formatTimer(Math.ceil(room.next_shrink_at - estNow));
  } else {
    phaseText = "FINITA";
    mainText = "00:00";
    shrinkText = "00:00";
  }

  const sig = `${phaseText}|${mainText}|${shrinkText}`;
  if (sig !== state.lastTimerSig) {
    state.lastTimerSig = sig;
    $("phase-label").textContent = phaseText;
    $("main-timer").textContent = mainText;
    $("shrink-timer").textContent = shrinkText;
    const pTimer = $("pocket-timer");
    const pLabel = $("pocket-timer-label");
    if (pTimer) pTimer.textContent = mainText;
    if (pLabel) {
      pLabel.textContent =
        room.phase === "playing"
          ? "TEMPO RIMASTO"
          : room.phase === "hiding"
          ? "NASCONDITI! TEMPO RIMASTO"
          : room.phase === "ended"
          ? "PARTITA FINITA"
          : "DURATA PARTITA";
    }
  }
  const pWarn = $("pocket-warn");
  if (pWarn && gs.self) {
    if (gs.self.out_of_zone && gs.self.role === "hider" && !gs.self.caught && room.phase === "playing" && !(gs.self.zone_shield_remaining > 0)) {
      pWarn.classList.remove("hidden");
    } else {
      pWarn.classList.add("hidden");
    }
  }

  // Smooth 1-by-1 second tick on pinged & offline/stale marker labels
  if (gs.players) {
    for (const p of gs.players) {
      const marker = state.playerMarkers[p.id];
      const el = marker ? marker.getElement() : null;
      const lbl = el ? el.querySelector(".marker-label") : null;
      if (!lbl) continue;
      if (p.pos_mode === "ping" && p.ping_at) {
        const age = Math.max(0, Math.floor(estNow - p.ping_at));
        const offFlag = !p.connected ? " ⚠️" : "";
        const nextText = `${p.name} (${age}s fa)${offFlag}`;
        if (lbl.textContent !== nextText) lbl.textContent = nextText;
      } else if (p.id !== gs.self?.id && p.pos_mode === "live" && p.last_pos_at) {
        const staleSec = Math.max(0, Math.floor(estNow - p.last_pos_at));
        const isStale = !p.connected || (!room.paused && staleSec >= 45);
        if (isStale) {
          el.classList.add("offline-stale");
          const suffix = !p.connected ? " ⚠️ Off" : ` ⚠️ (${formatStaleAge(staleSec)})`;
          const showOutAlert = room.phase === "playing" && p.out_of_zone && p.role === "hider" && !p.caught && !p.is_shielded;
          const baseExtra = showOutAlert ? " ⚠️FUORI" : p.is_revealed ? " 🎯" : "";
          const nextText = `${p.name}${baseExtra}${suffix}`;
          if (lbl.textContent !== nextText) lbl.textContent = nextText;
        }
      }
    }
  }
}

setInterval(updateTimers, 200);

function updateMapEntities(room, self, players) {
  if (!state.map) return;
  const center = [room.settings.center_lat, room.settings.center_lng];
  state.zoneLat = center[0];
  state.zoneLng = center[1];
  state.zoneRadius = room.current_radius;
  updateGeoCircleMarker(state.zoneCircle, state.zoneLat, state.zoneLng, state.zoneRadius, "safe-zone");

  // Auto-follow zone center for ALL players whenever host moves the zone (or on first join in lobby)
  const centerKey = `${center[0].toFixed(5)},${center[1].toFixed(5)}`;
  if (state.lastZoneCenterKey === null) {
    state.lastZoneCenterKey = centerKey;
    if (centerKey !== `${ARSEGO_COORDS[0].toFixed(5)},${ARSEGO_COORDS[1].toFixed(5)}`) {
      state.map.setView(center, Math.max(state.map.getZoom(), 16), { animate: true });
    }
  } else if (room.phase === "lobby" && centerKey !== state.lastZoneCenterKey) {
    state.lastZoneCenterKey = centerKey;
    state.map.setView(center, Math.max(state.map.getZoom(), 15), { animate: true });
  }

  // Show draggable center marker only to host in lobby
  if (room.phase === "lobby" && self.is_host) {
    state.zoneCenterMarker.setLatLng(center);
    if (!state.map.hasLayer(state.zoneCenterMarker)) {
      state.zoneCenterMarker.addTo(state.map);
    }
  } else if (state.map.hasLayer(state.zoneCenterMarker)) {
    state.map.removeLayer(state.zoneCenterMarker);
  }

  const estNow = room.paused && room.paused_at ? room.paused_at : Date.now() / 1000 + state.serverOffset;
  const seenIds = new Set();
  for (const p of players) {
    if (p.lat === null || p.lng === null) continue;
    seenIds.add(p.id);
    const isSelf = p.id === self.id;

    let dotClass = p.caught ? "caught" : p.role;
    if (isSelf) dotClass += " self";
    const showOutAlert = room.phase === "playing" && p.out_of_zone && p.role === "hider" && !p.caught && !p.is_shielded;
    if (p.is_revealed || showOutAlert) dotClass += " revealed";

    const staleSec = p.last_pos_at ? Math.max(0, Math.floor(estNow - p.last_pos_at)) : 0;
    const isOfflineStale = !isSelf && (!p.connected || (!room.paused && p.last_pos_at && staleSec >= 45));

    let extraLabel = "";
    if (p.pos_mode === "ping" && (p.ping_at || p.ping_age !== null)) {
      const age = p.ping_at ? Math.max(0, Math.floor(estNow - p.ping_at)) : p.ping_age;
      extraLabel = ` (${age}s fa)${!p.connected ? " ⚠️" : ""}`;
    } else {
      if (showOutAlert) extraLabel = " ⚠️FUORI";
      else if (p.is_revealed) extraLabel = " 🎯";
      if (isOfflineStale) {
        extraLabel += !p.connected ? " ⚠️ Off" : ` ⚠️ (${formatStaleAge(staleSec)})`;
      }
    }

    const customStyle = p.color && !p.caught && !p.is_revealed && !showOutAlert ? `style="background:${p.color};"` : "";
    const avatarClass = p.avatar ? " has-avatar" : "";
    const avatarHtml = p.avatar ? escapeHtml(p.avatar) : "";
    const icon = L.divIcon({
      className: isOfflineStale ? "player-marker offline-stale" : "player-marker",
      html: `<div class="marker-dot ${dotClass}${avatarClass}" ${customStyle}>${avatarHtml}</div><div class="marker-label">${escapeHtml(p.name)}${extraLabel}</div>`,
      iconSize: [100, 40],
      iconAnchor: [50, p.avatar ? 13 : 9],
    });

    const dotZ = isSelf ? 200 : 0;
    if (state.playerMarkers[p.id]) {
      state.playerMarkers[p.id].setLatLng([p.lat, p.lng]);
      state.playerMarkers[p.id].setIcon(icon);
      if (typeof state.playerMarkers[p.id].setZIndexOffset === "function") {
        state.playerMarkers[p.id].setZIndexOffset(dotZ);
      }
    } else {
      state.playerMarkers[p.id] = L.marker([p.lat, p.lng], { icon, zIndexOffset: dotZ }).addTo(state.map);
    }
  }

  for (const id of Object.keys(state.playerMarkers)) {
    if (!seenIds.has(id)) {
      state.map.removeLayer(state.playerMarkers[id]);
      delete state.playerMarkers[id];
    }
  }

  // Optional: Golden Drop marker
  if (room.drop && room.phase === "playing") {
    const dropIcon = L.divIcon({
      className: "player-marker",
      html: `<div class="marker-dot drop"></div><div class="marker-label">💰 +${room.drop.reward} pt</div>`,
      iconSize: [100, 40],
      iconAnchor: [50, 12],
    });
    if (state.dropMarker) {
      state.dropMarker.setLatLng([room.drop.lat, room.drop.lng]);
    } else {
      state.dropMarker = L.marker([room.drop.lat, room.drop.lng], { icon: dropIcon }).addTo(state.map);
    }
  } else if (state.dropMarker) {
    state.map.removeLayer(state.dropMarker);
    state.dropMarker = null;
  }

  // Optional: Decoy markers
  const seenDecoys = new Set();
  for (const d of room.decoys || []) {
    seenDecoys.add(d.id);
    const label = d.is_own ? `🎭 Falso (${escapeHtml(d.name)})` : escapeHtml(d.name);
    const dIcon = L.divIcon({
      className: "player-marker",
      html: `<div class="marker-dot decoy"></div><div class="marker-label">${label}</div>`,
      iconSize: [100, 34],
      iconAnchor: [50, 9],
    });
    if (state.decoyMarkers[d.id]) {
      state.decoyMarkers[d.id].setLatLng([d.lat, d.lng]);
      state.decoyMarkers[d.id].setIcon(dIcon);
    } else {
      state.decoyMarkers[d.id] = L.marker([d.lat, d.lng], { icon: dIcon }).addTo(state.map);
    }
  }
  for (const id of Object.keys(state.decoyMarkers)) {
    if (!seenDecoys.has(id)) {
      state.map.removeLayer(state.decoyMarkers[id]);
      delete state.decoyMarkers[id];
    }
  }

  // Glowing approximate clue rings ("Impronte Luminose") visible only to seekers
  const seenClues = new Set();
  for (const c of room.clues || []) {
    seenClues.add(c.id);
    if (state.clueMarkers[c.id]) {
      updateGeoCircleMarker(state.clueMarkers[c.id], c.lat, c.lng, c.radius, "clue");
    } else {
      const cDiam = radiusMetersToDiameterPx(c.lat, c.radius, state.map.getZoom());
      state.clueMarkers[c.id] = L.marker([c.lat, c.lng], {
        interactive: false,
        keyboard: false,
        zIndexOffset: -800,
        icon: L.divIcon({
          className: "geo-circle-marker",
          html: `<div class="geo-circle-ring clue" style="width:${cDiam}px;height:${cDiam}px;"></div>`,
          iconSize: [0, 0],
          iconAnchor: [0, 0],
        }),
      }).addTo(state.map);
    }
  }
  for (const id of Object.keys(state.clueMarkers)) {
    if (!seenClues.has(id)) {
      state.map.removeLayer(state.clueMarkers[id]);
      delete state.clueMarkers[id];
    }
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeJsAttr(str) {
  return escapeHtml(String(str).replace(/\\/g, "").replace(/'/g, "").replace(/[\r\n]/g, " "));
}

// Top & Map Buttons — open QR invite modal WITHOUT auto-copying link
function getCurrentInviteInfo() {
  const code = $("hud-room-code").textContent;
  return { code, url: `${location.origin}/?code=${encodeURIComponent(code)}` };
}

function copyInviteLink() {
  const { code, url } = getCurrentInviteInfo();
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).catch(() => {});
  } else {
    try {
      const ta = document.createElement("textarea");
      ta.value = url;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    } catch (_) {}
  }
  showToast(`📋 Link d'invito copiato! (${code})`);
}

$("btn-copy-code").addEventListener("click", () => {
  const { code, url } = getCurrentInviteInfo();
  if (!code || code === "------") return;
  $("invite-modal-code").textContent = code;
  const qrBox = $("invite-qr-container");
  if (qrBox) {
    if (typeof window.qrcode === "function") {
      try {
        const qr = window.qrcode(0, "M");
        qr.addData(url);
        qr.make();
        qrBox.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 0, scalable: true });
      } catch (_) {
        qrBox.innerHTML = `<div style="color:#111;padding:12px;font-weight:700;">Codice: ${escapeHtml(code)}</div>`;
      }
    } else {
      qrBox.innerHTML = `<div style="color:#111;padding:12px;font-weight:700;">QR non disponibile — usa Copia Link</div>`;
    }
  }
  $("invite-modal").classList.remove("hidden");
});

$("btn-modal-copy-link")?.addEventListener("click", copyInviteLink);
$("btn-modal-share-link")?.addEventListener("click", async () => {
  const { code, url } = getCurrentInviteInfo();
  if (navigator.share) {
    try {
      await navigator.share({
        title: "Nascondino Arsego",
        text: `Entra nella mia partita di Nascondino Arsego! Codice: ${code}`,
        url,
      });
      return;
    } catch (_) {
      return;
    }
  }
  copyInviteLink();
});
$("btn-close-invite")?.addEventListener("click", () => $("invite-modal").classList.add("hidden"));
$("invite-modal")?.addEventListener("click", (e) => {
  if (e.target === $("invite-modal")) $("invite-modal").classList.add("hidden");
});

const pocketBtn = $("btn-pocket-mode");
const pocketOverlay = $("pocket-overlay");
const pocketTrack = $("pocket-slide-track");
const pocketThumb = $("pocket-slide-thumb");

if (pocketBtn && pocketOverlay && pocketTrack && pocketThumb) {
  pocketBtn.addEventListener("click", () => {
    requestWakeLock();
    pocketThumb.style.transform = "translateX(0px)";
    pocketOverlay.classList.remove("hidden");
  });

  let sliding = false;
  let startX = 0;
  let maxSlide = 0;

  const startSlide = (clientX) => {
    sliding = true;
    startX = clientX;
    maxSlide = Math.max(100, pocketTrack.clientWidth - pocketThumb.offsetWidth - 8);
  };

  const moveSlide = (clientX) => {
    if (!sliding) return;
    const dx = Math.max(0, Math.min(maxSlide, clientX - startX));
    pocketThumb.style.transform = `translateX(${dx}px)`;
    if (dx >= maxSlide * 0.85) {
      sliding = false;
      pocketThumb.style.transform = "translateX(0px)";
      pocketOverlay.classList.add("hidden");
    }
  };

  const endSlide = () => {
    if (!sliding) return;
    sliding = false;
    pocketThumb.style.transition = "transform 0.18s ease";
    pocketThumb.style.transform = "translateX(0px)";
    setTimeout(() => (pocketThumb.style.transition = ""), 200);
  };

  pocketThumb.addEventListener("touchstart", (e) => {
    if (!e.touches || !e.touches.length) return;
    e.preventDefault();
    startSlide(e.touches[0].clientX);
  }, { passive: false });
  window.addEventListener("touchmove", (e) => {
    if (!sliding || !e.touches || !e.touches.length) return;
    e.preventDefault();
    moveSlide(e.touches[0].clientX);
  }, { passive: false });
  window.addEventListener("touchend", endSlide);
  window.addEventListener("touchcancel", endSlide);

  pocketThumb.addEventListener("mousedown", (e) => startSlide(e.clientX));
  window.addEventListener("mousemove", (e) => moveSlide(e.clientX));
  window.addEventListener("mouseup", endSlide);
}

const enableCompassBtn = $("btn-enable-compass");
if (enableCompassBtn) {
  enableCompassBtn.addEventListener("click", () => startCompass(true));
}

const resetNorthBtn = $("btn-reset-north");
if (resetNorthBtn) {
  resetNorthBtn.addEventListener("click", () => {
    startCompass(true);
    if (state.map && typeof state.map.setBearing === "function") {
      state.map.setBearing(0);
      const degInfo =
        state.lastCompassAt && state.headingDeg !== null
          ? ` (bussola: ${Math.round(state.headingDeg)}°)`
          : state.compassStarted
          ? " (in attesa bussola...)"
          : "";
      showToast(`🧭 Mappa riportata a Nord!${degInfo}`);
    }
  });
}

const soundBtn = $("btn-toggle-sound");
if (soundBtn) {
  soundBtn.textContent = state.soundEnabled ? "🔊" : "🔇";
  soundBtn.addEventListener("click", () => {
    state.soundEnabled = !state.soundEnabled;
    safeStorageSet(localStorage, "na_sound", state.soundEnabled ? "1" : "0");
    soundBtn.textContent = state.soundEnabled ? "🔊" : "🔇";
    if (state.soundEnabled) {
      playTone([523, 659], 0.1, "sine", 0.15);
      vibrate([80]);
      showToast("🔊 Suoni e vibrazione attivi");
    } else {
      showToast("🔇 Suoni e vibrazione disattivati");
    }
  });
}

$("btn-center-me").addEventListener("click", () => {
  startCompass(true);
  if (!state.map) return;
  if (state.smoothedLat !== null) {
    state.map.setView([state.smoothedLat, state.smoothedLng], Math.max(state.map.getZoom(), 17));
  } else {
    showToast("In attesa del segnale GPS...");
  }
});

$("btn-center-arsego").addEventListener("click", () => {
  if (!state.map) return;
  const gs = state.gameState;
  const c = gs ? [gs.room.settings.center_lat, gs.room.settings.center_lng] : ARSEGO_COORDS;
  state.map.setView(c, 16);
});

$("btn-toggle-sat").addEventListener("click", () => {
  if (!state.map) return;
  state.isSatellite = !state.isSatellite;
  if (state.isSatellite) {
    state.map.removeLayer(state.osmLayer);
    state.satLayer.addTo(state.map);
    showToast("🛰️ Vista Satellite");
  } else {
    state.map.removeLayer(state.satLayer);
    state.osmLayer.addTo(state.map);
    showToast("🗺️ Vista Mappa");
  }
});

// Lobby Actions
$("btn-randomize-roles").addEventListener("click", () => sendWS({ action: "randomize_roles" }));
$("btn-start-game").addEventListener("click", () => sendWS({ action: "start_game" }));
$("btn-back-lobby").addEventListener("click", () => sendWS({ action: "reset_lobby" }));
$("btn-leave-lobby-host")?.addEventListener("click", leaveRoom);
$("btn-leave-lobby-guest")?.addEventListener("click", leaveRoom);

// Bottom Nav & Drawer
document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.activeTab = tab;

    if (tab === "map") {
      $("drawer").classList.add("hidden");
    } else {
      $("drawer").classList.remove("hidden");
      renderDrawerContent(true);
    }
  });
});

$("btn-close-drawer").addEventListener("click", () => {
  $("drawer").classList.add("hidden");
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
  document.querySelector('.nav-btn[data-tab="map"]').classList.add("active");
  state.activeTab = "map";
});

// Track active press inside drawer so live GPS updates never destroy a button mid-click!
const drawerEl = $("drawer");
if (drawerEl) {
  let pressSafetyTimer = null;
  let pressReleaseTimer = null;
  const endPress = () => {
    clearTimeout(pressSafetyTimer);
    pressSafetyTimer = null;
    if (!state.drawerPressed) return;
    clearTimeout(pressReleaseTimer);
    pressReleaseTimer = setTimeout(() => {
      pressReleaseTimer = null;
      state.drawerPressed = false;
      if (state.drawerNeedsRefresh && state.activeTab !== "map") {
        state.drawerNeedsRefresh = false;
        renderDrawerContent();
      }
    }, 120);
  };
  const startPress = () => {
    clearTimeout(pressReleaseTimer);
    pressReleaseTimer = null;
    state.drawerPressed = true;
    clearTimeout(pressSafetyTimer);
    // Safety auto-release so drawer updates can NEVER stay stuck on quirky Android browsers
    pressSafetyTimer = setTimeout(endPress, 1200);
  };
  drawerEl.addEventListener("pointerdown", startPress, { passive: true });
  drawerEl.addEventListener("touchstart", startPress, { passive: true });
  window.addEventListener("pointerup", endPress, { passive: true });
  window.addEventListener("touchend", endPress, { passive: true });
  window.addEventListener("touchcancel", endPress, { passive: true });
  window.addEventListener("pointercancel", endPress, { passive: true });
}

function renderDrawerContent(force = false) {
  const gs = state.gameState;
  if (!gs) return;
  const body = $("drawer-body");
  const title = $("drawer-title");

  // Never replace drawer DOM mid-tap/click (prevents swallowed button clicks during live GPS ticks!)
  if (!force && state.drawerPressed) {
    state.drawerNeedsRefresh = true;
    return;
  }

  // Never wipe the settings form while the user is typing or viewing search results
  if (state.activeTab === "settings") {
    const s = gs.room.settings;
    const key = `${gs.room.phase}-${gs.self.is_host}-${gs.room.paused}-${s.movement_mode}-${s.initial_radius}-${s.min_radius}-${s.match_duration_min}-${s.hide_time_sec}-${s.shrink_interval_min}-${s.ping_interval_sec}-${s.enable_flash_quests}-${s.enable_quick_chat}-${s.enable_drops}`;
    const alreadyBuilt = state.renderedTab === "settings" && state.renderedSettingsKey === key && $("place-search-input");
    if (!force && alreadyBuilt) {
      return;
    }
    state.renderedSettingsKey = key;
  }
  state.renderedTab = state.activeTab;

  const setDrawerHtml = (html) => {
    if (force || state.lastDrawerHtml !== html) {
      state.lastDrawerHtml = html;
      body.innerHTML = html;
    }
  };

  if (state.activeTab === "abilities") {
    title.textContent = `⚡ Abilità & Quest (${gs.self.points} pt)`;
    let html = "";

    // Radar live seeker info if radar active
    if (gs.self.radar_remaining > 0 && state.smoothedLat !== null) {
      const seekers = gs.players.filter((p) => p.role === "seeker" && p.lat !== null);
      const list = seekers
        .map((s) => {
          const d = Math.round(haversineMeters(state.smoothedLat, state.smoothedLng, s.lat, s.lng));
          const dir = bearingText(state.smoothedLat, state.smoothedLng, s.lat, s.lng);
          return `<div>🔴 <strong>${escapeHtml(s.name)}</strong>: ${d}m (${dir})</div>`;
        })
        .join("");
      html += `<div class="card" style="border-color:#8b5cf6"><strong>📡 Radar Cercatori (${gs.self.radar_remaining}s)</strong>${list || "<div class='muted'>Nessun cercatore con GPS</div>"}</div>`;
    }

    // Active Flash Quest (optional)
    if (gs.room.flash_quest) {
      const fq = gs.room.flash_quest;
      const fpct = Math.min(100, Math.round((fq.progress / fq.target) * 100));
      html += `
        <div class="card" style="border-color:#fbbf24;">
          <div class="card-row">
            <strong>${fq.completed ? "✅" : "⚡"} ${escapeHtml(fq.title)} (${fq.remaining}s)</strong>
            <span class="muted">+${fq.reward} pt</span>
          </div>
          <p class="muted">${escapeHtml(fq.desc)} (${fq.progress}/${fq.target})</p>
          <div class="progress-bar"><div class="progress-fill" style="width:${fpct}%;background:#fbbf24;"></div></div>
        </div>`;
    }

    html += `<h4>Abilità Attivabili</h4>`;
    for (const ab of gs.abilities) {
      const blockedByFog = ab.id === "scan" && gs.room.fog_remaining > 0;
      const canUse =
        gs.room.phase === "playing" &&
        !gs.room.paused &&
        !gs.self.caught &&
        !blockedByFog &&
        gs.self.points >= ab.cost &&
        ab.cooldown_remaining === 0;
      const btnLabel = gs.room.paused
        ? "In pausa"
        : blockedByFog
        ? "Nebbia"
        : ab.cooldown_remaining > 0
        ? `Ricarica ${ab.cooldown_remaining}s`
        : ab.cost === 0
        ? "GRATIS"
        : `${ab.cost} pt`;
      html += `
        <div class="card">
          <div class="card-row">
            <div>
              <strong>${escapeHtml(ab.name)}</strong>
              <p class="muted">${escapeHtml(ab.description)}</p>
            </div>
            <button class="btn btn-purple btn-sm" ${canUse ? "" : "disabled"} onclick="triggerAbility('${ab.id}')">${btnLabel}</button>
          </div>
        </div>`;
    }

    html += `<h4 style="margin-top:6px;">Quest (+5 pt ogni 10s nascosto • +1 pt ogni 50m • Casse +100 pt)</h4>`;
    for (const q of gs.quests) {
      const pct = Math.min(100, Math.round((q.progress / q.target) * 100));
      html += `
        <div class="card">
          <div class="card-row">
            <strong>${q.completed ? "✅" : "🎯"} ${escapeHtml(q.title)}</strong>
            <span class="muted">+${q.reward} pt</span>
          </div>
          <p class="muted">${escapeHtml(q.desc)} (${q.progress}/${q.target})</p>
          <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
        </div>`;
    }
    setDrawerHtml(html);
  } else if (state.activeTab === "players") {
    title.textContent = `👥 Giocatori (${gs.players.length})`;
    const emojis = ["", "🦊", "👻", "🥷", "🔥", "🦁", "🐸", "🐼", "⚡", "👑"];
    const colors = ["", "#10b981", "#3b82f6", "#f59e0b", "#a855f7", "#ec4899", "#06b6d4", "#ef4444"];
    const profileCard = `
      <div class="card">
        <strong>🎨 Personalizza il tuo puntino</strong>
        <div class="picker-row">
          ${emojis
            .map(
              (em) =>
                `<button class="emoji-chip ${gs.self.avatar === em ? "active" : ""}" onclick="setProfileAvatar('${em}')">${em || "•"}</button>`
            )
            .join("")}
        </div>
        <div class="picker-row" style="margin-top:8px;">
          ${colors
            .map(
              (col) =>
                `<button class="color-chip ${gs.self.color === col ? "active" : ""}" style="background:${col || "#6b7280"};" onclick="setProfileColor('${col}')" title="${col || "Default"}"></button>`
            )
            .join("")}
        </div>
      </div>`;
    const hist = gs.room.history;
    const historyCard =
      hist && hist.rounds_played > 0
        ? `<div class="card">
            <strong>🏆 Storico del Pomeriggio (${hist.rounds_played} round)</strong>
            <div class="muted" style="margin:4px 0 6px;">🟢 Nascondini: ${hist.hider_wins} • 🔴 Cercatori: ${hist.seeker_wins}</div>
            ${hist.wins_by_player
              .slice(0, 5)
              .map((w, i) => `<div style="font-size:0.84rem;">${i === 0 ? "👑" : "•"} <strong>${escapeHtml(w.name)}</strong>: ${w.wins} vittori${w.wins === 1 ? "a" : "e"}</div>`)
              .join("")}
          </div>`
        : "";
    setDrawerHtml(
      profileCard +
      historyCard +
      gs.players
      .map((p) => {
        const badge = p.caught ? "💀 Catturato" : p.role === "seeker" ? "🔴 Cercatore" : "🟢 Nascondino";
        let actions = "";
        if (gs.room.phase === "lobby" && (gs.self.is_host || p.id === gs.self.id)) {
          const nextRole = p.role === "hider" ? "seeker" : "hider";
          const nextLabel = nextRole === "seeker" ? "Fai Cercatore" : "Fai Nascondino";
          actions += `<button class="btn btn-secondary btn-sm" onclick="changeRole('${p.id}', '${nextRole}')">${nextLabel}</button>`;
        }
        if (
          gs.room.phase === "playing" &&
          gs.self.role === "hider" &&
          !gs.self.caught &&
          p.role === "hider" &&
          !p.caught &&
          p.id !== gs.self.id
        ) {
          actions += `<button class="btn btn-accent btn-sm" ${gs.self.points >= 50 && !gs.room.paused ? "" : "disabled"} onclick="giftPoints('${p.id}', 50)">🎁 +50 pt</button>`;
        }
        if (gs.self.is_host && gs.room.phase !== "lobby") {
          actions += `<button class="btn btn-secondary btn-sm" onclick="resetPlayerPoints('${p.id}', '${escapeJsAttr(p.name)}')">🔄 0 pt</button>`;
        }
        if (
          (gs.room.phase === "playing" || gs.room.phase === "hiding") &&
          p.role === "hider" &&
          !p.caught &&
          (gs.self.role === "seeker" || gs.self.is_host || p.id === gs.self.id)
        ) {
          actions += `<button class="btn btn-danger btn-sm" ${gs.room.paused ? "disabled" : ""} onclick="catchPlayer('${p.id}')">Catturato!</button>`;
        }
        const estNow = gs.room.paused && gs.room.paused_at ? gs.room.paused_at : Date.now() / 1000 + state.serverOffset;
        const staleSec = p.last_pos_at ? Math.max(0, Math.floor(estNow - p.last_pos_at)) : 0;
        const signalNote = !p.connected
          ? "• Disconnesso"
          : p.id !== gs.self.id && !gs.room.paused && p.last_pos_at && staleSec >= 45
          ? `• ⚠️ Segnale perso (${formatStaleAge(staleSec)})`
          : "";
        return `
          <div class="card card-row">
            <div>
              <strong>${p.avatar ? `${escapeHtml(p.avatar)} ` : ""}${escapeHtml(p.name)} ${p.is_host ? "👑" : ""}</strong>
              <div class="muted">${badge} ${signalNote}</div>
            </div>
            <div style="display:flex;gap:6px;">${actions}</div>
          </div>`;
      })
      .join("")
    );
  } else if (state.activeTab === "settings") {
    title.textContent = "⚙️ Zona & Regole";
    const s = gs.room.settings;
    const dis = gs.self.is_host && gs.room.phase === "lobby" ? "" : "disabled";
    body.innerHTML = `
      <div class="card setting-row">
        <label>📍 Cambia Paese / Città (default: Arsego)</label>
        <div style="display:flex;gap:8px;">
          <input id="place-search-input" type="text" placeholder="Es. Camposampiero, Padova, Piazza..." ${dis} style="padding:10px 12px;font-size:0.9rem;"
            onkeydown="if(event.key==='Enter'){event.preventDefault();searchPlace();}" />
          <button class="btn btn-primary btn-sm" ${dis} onclick="searchPlace()">Cerca</button>
        </div>
        <div id="place-search-results" style="display:flex;flex-direction:column;gap:6px;margin-top:4px;"></div>
        ${
          !dis
            ? `<div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap;">
                <button class="btn btn-secondary btn-sm" onclick="centerZoneOnArsego()">🏘️ Arsego (default)</button>
                <button class="btn btn-secondary btn-sm" onclick="centerZoneOnMe()">📍 Centra su di me</button>
               </div>`
            : `<p class="muted">Solo l'host in lobby può cambiare la zona.</p>`
        }
      </div>

      <div class="card setting-row">
        <label>Raggio Iniziale Zona <span>${s.initial_radius}m</span></label>
        <input type="range" min="50" max="2000" step="25" value="${s.initial_radius}" ${dis}
          oninput="this.previousElementSibling.querySelector('span').textContent=this.value+'m'"
          onchange="updateSetting('initial_radius', this.value)" />
      </div>

      <div class="card setting-row">
        <label>Raggio Minimo Finale <span>${s.min_radius}m</span></label>
        <input type="range" min="20" max="300" step="10" value="${s.min_radius}" ${dis}
          oninput="this.previousElementSibling.querySelector('span').textContent=this.value+'m'"
          onchange="updateSetting('min_radius', this.value)" />
      </div>

      <div class="card setting-row">
        <label>Durata Partita <span>${s.match_duration_min} min</span></label>
        <input type="range" min="5" max="60" step="1" value="${s.match_duration_min}" ${dis}
          oninput="this.previousElementSibling.querySelector('span').textContent=this.value+' min'"
          onchange="updateSetting('match_duration_min', this.value)" />
      </div>

      <div class="card setting-row">
        <label>Tempo per Nascondersi <span>${s.hide_time_sec}s</span></label>
        <input type="range" min="15" max="180" step="15" value="${s.hide_time_sec}" ${dis}
          oninput="this.previousElementSibling.querySelector('span').textContent=this.value+'s'"
          onchange="updateSetting('hide_time_sec', this.value)" />
      </div>

      <div class="card setting-row">
        <label>Restringi Zona Ogni <span>${s.shrink_interval_min} min</span></label>
        <input type="range" min="1" max="10" step="1" value="${s.shrink_interval_min}" ${dis}
          oninput="this.previousElementSibling.querySelector('span').textContent=this.value+' min'"
          onchange="updateSetting('shrink_interval_min', this.value)" />
      </div>

      <div class="card setting-row">
        <label>Aggiornamento Posizione Normale <span>${s.ping_interval_sec}s</span></label>
        <input type="range" min="5" max="60" step="5" value="${s.ping_interval_sec}" ${dis}
          oninput="this.previousElementSibling.querySelector('span').textContent=this.value+'s'"
          onchange="updateSetting('ping_interval_sec', this.value)" />
      </div>

      ${
        gs.self.is_host && (gs.room.phase === "hiding" || gs.room.phase === "playing")
          ? `<div class="card card-row">
              <div>
                <strong>${gs.room.paused ? "▶️ Riprendi Partita" : "⏸️ Pausa Partita"}</strong>
                <p class="muted">Congela timer, restringimento safe zone e ping finché riprendi.</p>
              </div>
              <button class="btn ${gs.room.paused ? "btn-accent" : "btn-primary"} btn-sm" onclick="togglePause()">
                ${gs.room.paused ? "Riprendi" : "Pausa"}
              </button>
            </div>
            <div class="card card-row">
              <div>
                <strong>⏹️ Chiudi Partita</strong>
                <p class="muted">Chiude il round in corso e riporta tutti nella lobby (stesso codice) per riaprirla quando vuoi.</p>
              </div>
              <button class="btn btn-danger btn-sm" onclick="closeMatchToLobby()">Chiudi</button>
            </div>`
          : gs.self.is_host && gs.room.phase === "ended"
          ? `<div class="card card-row">
              <div>
                <strong>🔄 Riapri in Lobby</strong>
                <p class="muted">Riporta tutti nella stessa stanza per avviare subito una nuova partita.</p>
              </div>
              <button class="btn btn-primary btn-sm" onclick="closeMatchToLobby()">Riapri</button>
            </div>`
          : ""
      }
      ${
        gs.self.is_host
          ? `<div class="card card-row">
              <div>
                <strong>🔄 Reset Punti (tutti)</strong>
                <p class="muted">Azzera subito i punti di tutti i giocatori nella stanza.</p>
              </div>
              <button class="btn btn-danger btn-sm" onclick="resetAllPoints()">Reset</button>
            </div>`
          : ""
      }

      <div class="card setting-row">
        <label>🚶 / 🚲 Modalità Movimento</label>
        <p class="muted">In modalità Bici il limite velocità sale (22 m/s) e il raggio parte a 1000m. I punti distanza restano +1 pt ogni 50m reali in entrambe le modalità.</p>
        <div style="display:flex;gap:8px;margin-top:6px;">
          <button class="btn ${s.movement_mode !== "bike" ? "btn-primary" : "btn-secondary"} btn-sm" style="flex:1;" ${dis} onclick="setMovementMode('foot')">🚶 A piedi</button>
          <button class="btn ${s.movement_mode === "bike" ? "btn-accent" : "btn-secondary"} btn-sm" style="flex:1;" ${dis} onclick="setMovementMode('bike')">🚲 Bici (1000m)</button>
        </div>
      </div>

      <h4 style="margin-top:6px;">🎮 Modalità Extra (attive di default)</h4>
      ${[
        ["enable_flash_quests", "⚡ Sfida Lampo", "Ogni pochi minuti compare una mini-quest a tempo (es. 45m reali in 60s) con +80 pt bonus."],
        ["enable_quick_chat", "💬 Messaggi Rapidi", "Aggiunge pulsanti rapidi nella scheda Eventi per avvisare gli amici senza aprire WhatsApp."],
        ["enable_drops", "💰 Cassa Punti (Drop)", "Ogni 2.5 min compare un pallino dorato in safe zone: il primo nascondino che ci arriva prende +100 pt."],
      ]
        .map(
          ([key, label, desc]) => `
        <div class="card card-row">
          <div style="flex:1;">
            <strong>${label}</strong>
            <p class="muted">${desc}</p>
          </div>
          <button class="toggle-btn ${s[key] ? "on" : "off"}" ${dis} onclick="toggleBoolSetting('${key}', ${!s[key]})">
            ${s[key] ? "ON" : "OFF"}
          </button>
        </div>`
        )
        .join("")}

      <div class="card card-row" style="margin-top:6px;">
        <div>
          <strong>🚪 Esci dalla Stanza</strong>
          <p class="muted">Torna subito alla schermata iniziale per creare o unirti a un'altra partita.</p>
        </div>
        <button class="btn btn-danger btn-sm" onclick="leaveRoom()">Esci</button>
      </div>
    `;
  } else if (state.activeTab === "events") {
    title.textContent = "📜 Cronologia Eventi";
    let quickHtml = "";
    if (gs.room.quick_messages && gs.room.quick_messages.length) {
      quickHtml = `
        <div class="card">
          <strong style="display:block;margin-bottom:8px;">💬 Messaggi Rapidi</strong>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${gs.room.quick_messages
              .map(
                (m) =>
                  `<button class="btn btn-secondary btn-sm" onclick="sendQuickMsg('${escapeJsAttr(m)}')">${escapeHtml(m)}</button>`
              )
              .join("")}
          </div>
        </div>`;
    }
    setDrawerHtml(
      quickHtml +
      [...gs.room.events]
        .reverse()
        .map((ev) => `<div class="event-item ${ev.kind}">${escapeHtml(ev.text)}</div>`)
        .join("")
    );
  }
}

// Global handlers for inline onclick
window.triggerAbility = (abilityId) => {
  if (abilityId === "reveal") {
    const gs = state.gameState;
    const targets = gs.players.filter((p) => p.role === "hider" && !p.caught && p.id !== gs.self.id);
    if (!targets.length) {
      showToast("Nessun altro nascondino attivo da rivelare!");
      return;
    }
    $("target-modal-title").textContent = "🎯 Scegli chi rivelare";
    $("target-modal-desc").textContent = "La posizione esatta del giocatore scelto sarà visibile a tutti i cercatori per 20 secondi!";
    $("target-list").innerHTML = targets
      .map(
        (t) =>
          `<button class="btn btn-danger" onclick="confirmTargetAbility('reveal', '${t.id}')">🎯 ${escapeHtml(t.name)}</button>`
      )
      .join("");
    $("target-modal").classList.remove("hidden");
  } else if (abilityId === "siren") {
    const gs = state.gameState;
    const targets = gs.players.filter((p) => !p.caught && p.id !== gs.self.id);
    if (!targets.length) {
      showToast("Nessun altro giocatore attivo!");
      return;
    }
    $("target-modal-title").textContent = "🔊 Fai suonare la Sirena a...";
    $("target-modal-desc").textContent = "Il telefono del giocatore scelto suonerà un allarme fortissimo per 4 secondi!";
    $("target-list").innerHTML = targets
      .map(
        (t) =>
          `<button class="btn btn-danger" onclick="confirmTargetAbility('siren', '${t.id}')">${t.role === "seeker" ? "🔴" : "🟢"} ${escapeHtml(t.name)}</button>`
      )
      .join("");
    $("target-modal").classList.remove("hidden");
  } else {
    sendWS({ action: "use_ability", ability_id: abilityId });
  }
};

window.confirmTargetAbility = (abilityId, targetId) => {
  $("target-modal").classList.add("hidden");
  sendWS({ action: "use_ability", ability_id: abilityId, target_id: targetId });
};

$("btn-cancel-target").addEventListener("click", () => {
  $("target-modal").classList.add("hidden");
});

window.changeRole = (targetId, role) => {
  sendWS({ action: "set_role", target_id: targetId, role });
};

window.setProfileAvatar = (avatar) => {
  sendWS({ action: "set_profile", avatar });
};

window.setProfileColor = (color) => {
  sendWS({ action: "set_profile", color });
};

window.giftPoints = (targetId, amount) => {
  sendWS({ action: "gift_points", target_id: targetId, amount });
};

window.setMovementMode = (mode) => {
  const payload = { action: "update_settings", movement_mode: mode };
  if (mode === "bike") {
    payload.initial_radius = 1000;
  } else {
    payload.initial_radius = 350;
  }
  sendWS(payload);
};

// Proximity Heartbeat Loop (speeds up as a seeker gets within 45m)
let lastBeatAt = 0;
setInterval(() => {
  const d = state.nearestSeekerDist;
  if (!state.soundEnabled || !isFinite(d) || d > 45) return;
  const intervalMs = Math.max(550, Math.min(2200, (d / 45) * 2200));
  const now = Date.now();
  if (now - lastBeatAt >= intervalMs) {
    lastBeatAt = now;
    playTone([110, 88], 0.09, "sine", 0.28);
    vibrate([60, 70, 90]);
  }
}, 250);

window.catchPlayer = (targetId) => {
  sendWS({ action: "catch_player", target_id: targetId });
};

window.updateSetting = (key, value) => {
  const numVal = Number(value);
  const s = state.gameState?.room?.settings;
  sendWS({ action: "update_settings", [key]: numVal });
  if (
    s &&
    ((key === "min_radius" && numVal > s.initial_radius) ||
      (key === "initial_radius" && numVal < s.min_radius))
  ) {
    setTimeout(() => {
      if (state.activeTab === "settings") renderDrawerContent(true);
    }, 350);
  }
};

window.toggleBoolSetting = (key, value) => {
  sendWS({ action: "update_settings", [key]: Boolean(value) });
};

window.sendQuickMsg = (text) => {
  sendWS({ action: "send_quick_msg", text });
};

window.centerZoneOnArsego = () => {
  sendWS({ action: "update_settings", center_lat: ARSEGO_COORDS[0], center_lng: ARSEGO_COORDS[1] });
  if (state.map) state.map.setView(ARSEGO_COORDS, 16);
  showToast("🏘️ Zona riportata su Arsego!");
};

window.searchPlace = async () => {
  const input = $("place-search-input");
  const resultsEl = $("place-search-results");
  if (!input || !resultsEl) return;
  const query = input.value.trim();
  if (!query) return showToast("Scrivi il nome di un paese o indirizzo.");

  resultsEl.innerHTML = `<div class="muted">🔍 Ricerca in corso...</div>`;
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=4&countrycodes=it&q=${encodeURIComponent(query)}`;
    const res = await fetch(url, { headers: { "Accept-Language": "it" } });
    let items = await res.json();
    // Fallback global search if no Italian result found
    if (!items.length) {
      const globalUrl = `https://nominatim.openstreetmap.org/search?format=json&limit=4&q=${encodeURIComponent(query)}`;
      const res2 = await fetch(globalUrl, { headers: { "Accept-Language": "it" } });
      items = await res2.json();
    }
    if (!items.length) {
      resultsEl.innerHTML = `<div class="muted">Nessun risultato trovato per "${escapeHtml(query)}".</div>`;
      return;
    }
    resultsEl.innerHTML = items
      .map(
        (it) => `
        <button class="btn btn-secondary btn-sm" style="justify-content:flex-start;text-align:left;font-weight:600;"
          onclick="selectPlace(${parseFloat(it.lat)}, ${parseFloat(it.lon)}, '${escapeJsAttr(it.display_name)}')">
          📍 ${escapeHtml(it.display_name.split(",").slice(0, 3).join(", "))}
        </button>`
      )
      .join("");
  } catch (e) {
    resultsEl.innerHTML = `<div class="muted">Errore nella ricerca. Riprova.</div>`;
  }
};

window.selectPlace = (lat, lng, label) => {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  sendWS({ action: "update_settings", center_lat: lat, center_lng: lng });
  if (state.map) state.map.setView([lat, lng], 16);
  const resultsEl = $("place-search-results");
  if (resultsEl) resultsEl.innerHTML = "";
  showToast(`📍 Zona spostata a: ${label.split(",")[0]}`);
};

window.centerZoneOnMe = () => {
  if (state.smoothedLat === null) return showToast("Segnale GPS non ancora pronto!");
  sendWS({ action: "update_settings", center_lat: state.smoothedLat, center_lng: state.smoothedLng });
  if (state.map) state.map.setView([state.smoothedLat, state.smoothedLng], 16);
};

window.resetAllPoints = () => {
  if (!confirm("Vuoi azzerare i punti di TUTTI i giocatori?")) return;
  sendWS({ action: "reset_points" });
  showToast("🔄 Punti di tutti azzerati!");
};

window.resetPlayerPoints = (targetId, targetName) => {
  if (!confirm(`Vuoi azzerare i punti di ${targetName}?`)) return;
  sendWS({ action: "reset_points", target_id: targetId });
  showToast(`🔄 Punti di ${targetName} azzerati!`);
};

window.togglePause = () => {
  sendWS({ action: "toggle_pause" });
};

window.closeMatchToLobby = () => {
  const phase = state.gameState?.room?.phase;
  if (phase === "hiding" || phase === "playing") {
    if (!confirm("Vuoi chiudere la partita in corso e tornare tutti in lobby? Potrai riaprirla subito con lo stesso codice.")) return;
    sendWS({ action: "reset_lobby", reason: "close" });
    showToast("⏹️ Partita chiusa! Tornati in lobby.");
  } else {
    sendWS({ action: "reset_lobby" });
  }
};

const resumeInlineBtn = $("btn-resume-inline");
if (resumeInlineBtn) {
  resumeInlineBtn.addEventListener("click", () => sendWS({ action: "toggle_pause" }));
}

const closeMatchInlineBtn = $("btn-close-match-inline");
if (closeMatchInlineBtn) {
  closeMatchInlineBtn.addEventListener("click", () => window.closeMatchToLobby());
}

// Replay Trails on End Game
const TRAIL_COLORS = ["#10b981", "#3b82f6", "#f59e0b", "#a855f7", "#ec4899", "#06b6d4", "#ef4444"];

function clearReplayTrails() {
  for (const layer of state.trailLayers) {
    state.map?.removeLayer(layer);
  }
  state.trailLayers = [];
  state.showingTrails = false;
}

const trailsBtn = $("btn-toggle-trails");
const showEndBtn = $("btn-show-end-banner");
if (showEndBtn) {
  showEndBtn.addEventListener("click", () => {
    clearReplayTrails();
    showEndBtn.classList.add("hidden");
    $("end-banner").classList.remove("hidden");
    if (trailsBtn) trailsBtn.textContent = "🎬 Vedi Percorsi";
  });
}
if (trailsBtn) {
  trailsBtn.addEventListener("click", () => {
    const gs = state.gameState;
    if (!gs || !gs.room.trails || !gs.room.trails.length || !state.map) return;
    if (state.showingTrails) {
      clearReplayTrails();
      trailsBtn.textContent = "🎬 Vedi Percorsi";
      $("end-banner").classList.remove("hidden");
      showEndBtn?.classList.add("hidden");
      return;
    }
    clearReplayTrails();
    const bounds = [];
    gs.room.trails.forEach((tr, idx) => {
      const color = tr.role === "seeker" ? "#ef4444" : TRAIL_COLORS[idx % TRAIL_COLORS.length];
      const poly = L.polyline(tr.points, { color, weight: 4, opacity: 0.9 }).addTo(state.map);
      poly.bindTooltip(tr.name, { permanent: false });
      state.trailLayers.push(poly);
      tr.points.forEach((pt) => bounds.push(pt));
    });
    if (bounds.length) {
      state.map.fitBounds(bounds, { padding: [50, 50] });
    }
    state.showingTrails = true;
    // Minimize banner so player can inspect the full map replay, with button to return
    $("end-banner").classList.add("hidden");
    showEndBtn?.classList.remove("hidden");
    showToast("🎬 Percorsi di tutti disegnati sulla mappa!");
  });
}
