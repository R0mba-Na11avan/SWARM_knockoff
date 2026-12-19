import { firebaseConfig } from './config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import {
  initializeAuth,
  browserLocalPersistence,
  browserSessionPersistence,
  indexedDBLocalPersistence,
  signInAnonymously,
  onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import {
  getDatabase,
  ref,
  set,
  update,
  get,
  onValue,
  push,
  remove,
  serverTimestamp,
  onDisconnect,
  runTransaction,
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-database.js';
import { seal, unseal, importKey, newKeyString, newRoomId } from './crypto.js';
import { zoneStages, zoneAt, insideZone, mulberry32 } from './geo.js';
import { assignRoles } from './roles.js';

// ---------------------------------------------------------------- constants

const DEV = new URLSearchParams(location.search).has('dev');
const EXPOSE_AFTER_MS = 30_000; // outside the zone this long: hunters see you live
const AUTO_TAG_AFTER_MS = 120_000; // outside this long: you're tagged
const LIVE_EVERY_MS = 5_000; // how often to share live position with your team
const MIN_PLAYERS = DEV ? 1 : 2;
const HOSTED_ROOM_TTL_MS = 12 * 3600_000;

const DEFAULT_SETTINGS = {
  durationMin: 45,
  headStartMin: 10,
  pingMin: 5,
  mode: 'classic',
  shrink: false,
  shrinkEveryMin: 10,
  finalRadiusM: 200,
  lockMode: 'awake',
  graceSec: 60,
  zone: null, // {lat, lng, r}, encrypted at rest
};

// ---------------------------------------------------------------- state

const S = {
  uid: null,
  offset: 0, // server clock minus local clock
  roomId: null,
  key: null,
  keyStr: null,
  joined: false,
  meta: null,
  settings: null,
  settingsLoaded: false,
  players: {},
  game: null, // decrypted game: {startAt, seed, rules (zone decrypted)}
  T: null, // {startAt, huntAt, endAt}
  stages: null,
  result: null,
  pings: {}, // k -> uid -> {lat,lng,acc,at,late}
  exposed: {}, // uid -> {lat,lng,acc,at,reason}
  live: {}, // uid -> {lat,lng,acc,at}
  chat: {}, // team -> [{id, uid, text, at}]
  events: [], // [{id, type, uid, by, reason, at}]
  myPos: null, // {lat,lng,acc,t}
  devPinned: false,
  outsideSince: null,
  exposedReason: null, // 'zone' | 'sos' | null
  lastLiveAt: 0,
  pingBusy: null,
  pingFailedK: null,
  seenPingK: null,
  seenEvents: null,
  seenChat: 0,
  lastPhase: null,
  lastStageIdx: 0,
  warnedStage: -1,
  tagging: false,
};

let app, auth, db;
const store = DEV ? sessionStorage : localStorage;

// ---------------------------------------------------------------- utils

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pad = (n) => String(n).padStart(2, '0');
const serverNow = () => Date.now() + S.offset;
const roomRef = (p = '') => ref(db, `rooms/${S.roomId}${p ? '/' + p : ''}`);
const me = () => S.players[S.uid];
const isHost = () => S.meta && S.meta.host === S.uid;
const nameOf = (uid) => (uid && S.players[uid] ? S.players[uid].name : 'Someone');

function fmt(ms) {
  const t = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  return `${Math.floor(s / 60)}m ago`;
}
function clockTime(serverT) {
  return new Date(serverT - S.offset).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

function show(name) {
  for (const el of document.querySelectorAll('.screen')) el.classList.toggle('active', el.id === 'screen-' + name);
  S.screen = name;
  if (name === 'lobby') setTimeout(() => lobbyMap?.invalidateSize(), 50);
  if (name === 'game') setTimeout(() => gameMap?.invalidateSize(), 50);
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('toasts').appendChild(el);
  setTimeout(() => el.classList.add('out'), 4200);
  setTimeout(() => el.remove(), 4800);
}

let audioCtx = null;
document.addEventListener(
  'pointerdown',
  () => {
    if (!audioCtx) {
      try {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      } catch {}
    }
  },
  { once: true },
);
function beep(freq = 880, ms = 160, times = 1) {
  if (!audioCtx) return;
  for (let i = 0; i < times; i++) {
    const t0 = audioCtx.currentTime + i * (ms / 1000 + 0.08);
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.3, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + ms / 1000);
    o.connect(g).connect(audioCtx.destination);
    o.start(t0);
    o.stop(t0 + ms / 1000 + 0.02);
  }
}
function buzz(pattern = 200) {
  try {
    navigator.vibrate?.(pattern);
  } catch {}
}
function alertUser(msg, { freq = 880, times = 1, vib = 200, kind = '' } = {}) {
  toast(msg, kind);
  beep(freq, 160, times);
  buzz(vib);
}

// ---------------------------------------------------------------- subscriptions

const subs = new Map();
function sub(key, path, cb, onCancel) {
  if (subs.has(key)) return;
  const unsub = onValue(
    ref(db, path),
    (snap) => cb(snap.val()),
    (err) => {
      subs.delete(key);
      console.warn('listener cancelled', path, err?.message);
      onCancel?.(err);
    },
  );
  subs.set(key, unsub);
}
function unsub(key) {
  const u = subs.get(key);
  if (u) u();
  subs.delete(key);
}
function unsubAll(prefix = '') {
  for (const k of [...subs.keys()]) if (k.startsWith(prefix)) unsub(k);
}

// Decrypt maps with a cache so unchanged ciphertext isn't re-decrypted.
const plainCache = new Map();
async function dec(sealed) {
  if (!sealed) return null;
  if (plainCache.has(sealed)) return plainCache.get(sealed);
  const v = await unseal(S.key, sealed);
  if (plainCache.size > 5000) plainCache.clear();
  plainCache.set(sealed, v);
  return v;
}

// ---------------------------------------------------------------- boot

async function boot() {
  if (!firebaseConfig.apiKey || firebaseConfig.apiKey.includes('PASTE')) return show('setup');
  if (!window.isSecureContext || !crypto.subtle) {
    $('loading-msg').textContent = 'This page must be served over HTTPS (or localhost).';
    return;
  }
  if (DEV) document.body.classList.add('dev');

  app = initializeApp(firebaseConfig);
  auth = initializeAuth(app, {
    persistence: DEV ? browserSessionPersistence : [indexedDBLocalPersistence, browserLocalPersistence],
  });
  db = getDatabase(app);
  onValue(ref(db, '.info/serverTimeOffset'), (s) => (S.offset = s.val() || 0));

  try {
    const user = await new Promise((res) => {
      const un = onAuthStateChanged(auth, (u) => {
        un();
        res(u);
      });
    });
    S.uid = (user || (await signInAnonymously(auth)).user).uid;
  } catch (e) {
    $('loading-msg').textContent =
      'Could not sign in: ' + (e.code || e.message) + '. Is Anonymous sign-in enabled in Firebase?';
    return;
  }

  $('home-name').value = store.getItem('name') || '';
  cleanupHostedRooms();
  setInterval(tick, 1000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      tick();
      acquireWake();
    }
  });

  const invite = parseInvite(location.hash);
  if (invite) history.replaceState(null, '', location.pathname + location.search);
  const saved = JSON.parse(store.getItem('room') || 'null');

  if (invite && saved && saved.id === invite.id) return resume(saved);
  if (invite) {
    $('home-join').value = invite.raw;
    if (store.getItem('name')) return doJoin();
    show('home');
    $('home-name').focus();
    return;
  }
  if (saved) return resume(saved);
  show('home');
}

async function resume(saved) {
  $('loading-msg').textContent = 'Rejoining…';
  try {
    await joinRoom(saved.id, saved.key, store.getItem('name') || 'Player');
  } catch (e) {
    store.removeItem('room');
    show('home');
    if (e.message) $('home-err').textContent = e.message;
  }
}

function parseInvite(text) {
  const m = String(text || '').match(/#?j=([a-z0-9]{12,40})\.([A-Za-z0-9_-]{20,30})/);
  return m ? { id: m[1], key: m[2], raw: text } : null;
}
function inviteLink() {
  return `${location.origin}${location.pathname}#j=${S.roomId}.${S.keyStr}`;
}

async function cleanupHostedRooms() {
  const list = JSON.parse(store.getItem('hosted') || '[]');
  const keep = [];
  const current = JSON.parse(store.getItem('room') || 'null');
  for (const r of list) {
    if (Date.now() - r.at > HOSTED_ROOM_TTL_MS && r.id !== current?.id) {
      remove(ref(db, `rooms/${r.id}`)).catch(() => {});
    } else keep.push(r);
  }
  store.setItem('hosted', JSON.stringify(keep));
}

// ---------------------------------------------------------------- home

function readName() {
  const n = $('home-name').value.trim().slice(0, 20);
  if (!n) {
    $('home-err').textContent = 'Enter your name first.';
    $('home-name').focus();
    return null;
  }
  store.setItem('name', n);
  return n;
}

$('btn-create').onclick = async () => {
  const name = readName();
  if (!name) return;
  $('btn-create').disabled = true;
  try {
    const id = newRoomId();
    const keyStr = newKeyString();
    const key = await importKey(keyStr);
    await set(ref(db, `rooms/${id}/meta`), { host: S.uid, createdAt: serverTimestamp(), status: 'lobby' });
    await set(ref(db, `rooms/${id}/players/${S.uid}`), {
      name: await seal(key, name),
      pref: 'random',
      online: true,
      joinedAt: serverTimestamp(),
    });
    await set(ref(db, `rooms/${id}/settings`), { ...DEFAULT_SETTINGS, zone: null });
    const hosted = JSON.parse(store.getItem('hosted') || '[]');
    hosted.push({ id, at: Date.now() });
    store.setItem('hosted', JSON.stringify(hosted));
    await joinRoom(id, keyStr, name);
  } catch (e) {
    $('home-err').textContent = 'Could not create game: ' + (e.code || e.message);
  } finally {
    $('btn-create').disabled = false;
  }
};

async function doJoin() {
  const name = readName();
  if (!name) return;
  const inv = parseInvite($('home-join').value);
  if (!inv) {
    $('home-err').textContent = "That doesn't look like an invite link.";
    show('home');
    return;
  }
  $('btn-join').disabled = true;
  try {
    await joinRoom(inv.id, inv.key, name);
  } catch (e) {
    show('home');
    $('home-err').textContent = e.message || String(e);
  } finally {
    $('btn-join').disabled = false;
  }
}
$('btn-join').onclick = doJoin;

async function joinRoom(id, keyStr, name) {
  const key = await importKey(keyStr);
  const metaSnap = await get(ref(db, `rooms/${id}/meta`));
  if (!metaSnap.exists()) throw new Error('That game no longer exists.');
  const meta = metaSnap.val();
  const pRef = ref(db, `rooms/${id}/players/${S.uid}`);
  let existing = null;
  try {
    existing = (await get(pRef)).val();
  } catch {
    existing = null; // not a member yet, so we can't read the player list
  }
  if (!existing) {
    if (meta.status !== 'lobby') throw new Error('That round already started. Ask the host to let you in next round.');
    await set(pRef, { name: await seal(key, name), pref: 'random', online: true, joinedAt: serverTimestamp() });
  }
  store.setItem('room', JSON.stringify({ id, key: keyStr }));
  enterRoom(id, key, keyStr);
}

function enterRoom(id, key, keyStr) {
  Object.assign(S, {
    roomId: id,
    key,
    keyStr,
    joined: true,
    meta: null,
    settings: null,
    settingsLoaded: false,
    players: {},
    game: null,
    T: null,
    stages: null,
    result: null,
    pings: {},
    exposed: {},
    live: {},
    chat: {},
    events: [],
    seenPingK: null,
    seenEvents: null,
  });
  $('home-err').textContent = '';
  const base = `rooms/${id}`;
  const gone = () => leaveLocal('You are no longer in that game.');

  sub('meta', `${base}/meta`, onMeta);
  sub('players', `${base}/players`, onPlayers, gone);
  sub('settings', `${base}/settings`, onSettings);
  sub('game', `${base}/game`, onGame);
  sub('result', `${base}/result`, (v) => {
    S.result = v;
    route();
  });
  sub('events', `${base}/events`, onEvents);
  sub('pings', `${base}/pings`, onPings);
  sub('exposed', `${base}/exposed`, onExposed);

  sub('conn', '.info/connected', (c) => {
    if (!c || !S.roomId) return;
    const onlineRef = ref(db, `${base}/players/${S.uid}/online`);
    if (!S.players[S.uid] && S.joined && Object.keys(S.players).length) return;
    onDisconnect(onlineRef).set(false).catch(() => {});
    set(onlineRef, true).catch(() => {});
  });
}

function resetRoundState() {
  Object.assign(S, {
    outsideSince: null,
    exposedReason: null,
    pingFailedK: null,
    pingBusy: null,
    tagging: false,
    lastLiveAt: 0,
    devPinned: false,
    live: {},
    chat: {},
    seenPingK: null,
    seenChat: 0,
  });
  setBanner(null);
  closeSheet();
  $('drawer').hidden = true;
  $('pocket').hidden = true;
  $('chat-dot').hidden = true;
  for (const x of mk.values()) x.remove();
  mk.clear();
  for (const x of circles.values()) x.remove();
  circles.clear();
}

function cancelPresence() {
  if (S.roomId && S.uid) onDisconnect(ref(db, `rooms/${S.roomId}/players/${S.uid}/online`)).cancel().catch(() => {});
}

function leaveLocal(msg) {
  if (!S.roomId) return;
  cancelPresence();
  unsubAll();
  stopGeo();
  releaseWake();
  store.removeItem('room');
  Object.assign(S, { roomId: null, key: null, keyStr: null, joined: false, meta: null, players: {}, game: null, result: null });
  resetRoundState();
  show('home');
  if (msg) $('home-err').textContent = msg;
}

// ---------------------------------------------------------------- data handlers

function onMeta(v) {
  if (!v) return leaveLocal('The host closed that game.');
  S.meta = v;
  document.body.classList.toggle('is-host', isHost());
  route();
}

let playersSeq = 0;
async function onPlayers(v) {
  const seq = ++playersSeq;
  const raw = v || {};
  if (S.joined && !raw[S.uid]) return leaveLocal('You were removed from the game.');
  const out = {};
  for (const [uid, p] of Object.entries(raw)) {
    if (!p || !p.name) continue; // stray node (e.g. a late onDisconnect write)
    out[uid] = { ...p, name: (await dec(p.name)) || '???' };
  }
  if (seq !== playersSeq) return;
  S.players = out;
  refreshSubs();
  renderLobby();
  renderGame();
}

async function onSettings(v) {
  if (!v) return;
  if (isHost() && S.settingsLoaded) return; // host is the only writer; don't fight its own edits
  const zone = v.zone ? await dec(v.zone) : null;
  S.settings = { ...DEFAULT_SETTINGS, ...v, zone };
  S.settingsLoaded = true;
  renderLobby();
}

async function onGame(v) {
  if (!v) {
    S.game = S.T = S.stages = null;
    route();
    return;
  }
  const zone = await dec(v.rules?.zone);
  if (!zone) return toast('Could not decrypt the game zone. Is your invite link complete?', 'bad');
  const rules = { ...DEFAULT_SETTINGS, ...v.rules, zone };
  const startAt = v.startAt;
  if (S.game && S.game.startAt !== startAt) resetRoundState();
  const huntAt = startAt + rules.headStartMin * 60000;
  const endAt = huntAt + rules.durationMin * 60000;
  S.game = { ...v, rules };
  S.T = { startAt, huntAt, endAt };
  S.stages = zoneStages(zone, rules, huntAt, endAt, v.seed);
  const nowIdx = S.stages.findLastIndex((st) => st.at <= serverNow());
  S.lastStageIdx = nowIdx;
  S.warnedStage = S.stages[nowIdx + 1] && S.stages[nowIdx + 1].at - serverNow() <= 60000 ? nowIdx + 1 : -1;
  S.lastPhase = null;
  route();
}

let pingSeq = 0;
async function onPings(v) {
  const seq = ++pingSeq;
  const out = {};
  for (const [k, byUid] of Object.entries(v || {})) {
    out[k] = {};
    for (const [uid, p] of Object.entries(byUid || {})) {
      const loc = await dec(p.d);
      if (loc) out[k][uid] = { ...loc, at: p.at, late: p.late || 0 };
    }
  }
  if (seq !== pingSeq) return;
  S.pings = out;
  const ks = Object.keys(out).map(Number);
  const maxK = ks.length ? Math.max(...ks) : -1;
  const m = me();
  if (S.seenPingK !== null && maxK > S.seenPingK && m && (m.role === 'hunter' || m.status === 'out')) {
    alertUser('Ping! Runner locations updated.', { freq: 660, times: 2, vib: [120, 80, 120] });
  }
  S.seenPingK = maxK;
  renderGame();
}

let exposedSeq = 0;
async function onExposed(v) {
  const seq = ++exposedSeq;
  const out = {};
  for (const [uid, p] of Object.entries(v || {})) {
    const loc = await dec(p.d);
    if (loc) out[uid] = { ...loc, at: p.at, reason: p.reason };
  }
  if (seq !== exposedSeq) return;
  S.exposed = out;
  const mine = out[S.uid];
  if (mine && !S.exposedReason) {
    S.exposedReason = mine.reason;
    if (mine.reason === 'zone' && S.outsideSince === null) S.outsideSince = serverNow() - EXPOSE_AFTER_MS;
  }
  renderGame();
}

async function onEvents(v) {
  const list = Object.entries(v || {})
    .map(([id, e]) => ({ id, ...e }))
    .sort((a, b) => (a.at || 0) - (b.at || 0));
  S.events = list;
  if (S.seenEvents === null) {
    S.seenEvents = new Set(list.map((e) => e.id));
    return;
  }
  for (const e of list) {
    if (S.seenEvents.has(e.id)) continue;
    S.seenEvents.add(e.id);
    if (e.uid === S.uid) continue;
    const who = nameOf(e.uid);
    if (e.type === 'tag') {
      const how = e.reason === 'zone' ? 'stayed outside the zone' : e.by ? `was tagged by ${nameOf(e.by)}` : 'was tagged';
      const what = e.infected ? ' and joined the hunters' : '';
      alertUser(`${who} ${how}${what}.`, { freq: 520, vib: 300 });
    } else if (e.type === 'exposed') {
      alertUser(`${who} left the zone. Now visible to everyone.`, { freq: 990, vib: 150 });
    } else if (e.type === 'sos') {
      alertUser(`${who} needs help. Their location is shown on the map.`, { freq: 1200, times: 3, vib: [300, 100, 300, 100, 300], kind: 'bad' });
    }
  }
  if (S.screen === 'results') renderResults();
}

function refreshSubs() {
  const m = me();
  if (!m || !S.meta || !S.roomId) return;
  const base = `rooms/${S.roomId}`;
  const running = S.meta.status === 'running';
  const meOut = m.status === 'out';

  // Live positions: teammates only (everyone once you're out). Rules enforce this too.
  const wantLive = new Map();
  if (running) {
    for (const [uid, p] of Object.entries(S.players)) {
      if (uid === S.uid) continue;
      if (p.role === m.role || meOut) wantLive.set(`live:${uid}:${p.role}:${m.role}:${m.status}`, uid);
    }
  }
  for (const k of [...subs.keys()]) {
    if (k.startsWith('live:') && !wantLive.has(k)) {
      unsub(k);
      delete S.live[k.split(':')[1]];
    }
  }
  for (const [k, uid] of wantLive) {
    let seq = 0;
    sub(k, `${base}/live/${uid}`, async (v) => {
      const mySeq = ++seq;
      const loc = v ? await dec(v.d) : null;
      if (mySeq !== seq) return;
      if (loc) S.live[uid] = { ...loc, at: v.at };
      else delete S.live[uid];
      renderGame();
    });
  }

  // Team chat
  const teams = running ? (meOut ? ['hunter', 'runner'] : [m.role]) : [];
  const wantChat = new Map(teams.map((t) => [`chat:${t}:${m.role}:${m.status}`, t]));
  for (const k of [...subs.keys()]) {
    if (k.startsWith('chat:') && !wantChat.has(k)) {
      unsub(k);
      delete S.chat[k.split(':')[1]];
    }
  }
  for (const [k, team] of wantChat) {
    sub(k, `${base}/chat/${team}`, async (v) => {
      const list = [];
      for (const [id, msg] of Object.entries(v || {})) {
        const text = await dec(msg.d);
        if (text != null) list.push({ id, uid: msg.uid, text, at: msg.at || 0, team });
      }
      S.chat[team] = list;
      renderChat();
    });
  }
}

// ---------------------------------------------------------------- routing

function route() {
  if (!S.roomId || !S.meta) return;
  if (S.meta.status === 'lobby') {
    stopGeo();
    releaseWake();
    if (S.screen !== 'lobby') resetRoundState();
    show('lobby');
    renderLobby();
    return;
  }
  if (S.result) {
    stopGeo();
    releaseWake();
    if (S.screen !== 'results') {
      closeSheet();
      $('drawer').hidden = true;
      $('pocket').hidden = true;
      setBanner(null);
    }
    show('results');
    renderResults();
    return;
  }
  if (S.game && S.stages) {
    if (S.screen !== 'game') {
      show('game');
      initGameMap();
      fitZone();
    }
    startGeo();
    acquireWake();
    renderGame();
  }
}

// ---------------------------------------------------------------- lobby

let lobbyMap = null;
let lobbyZone = null;

function initLobbyMap() {
  if (lobbyMap) return;
  lobbyMap = L.map('lobby-map', { zoomControl: false, attributionControl: true }).setView([30, 0], 2);
  addTiles(lobbyMap);
  lobbyMap.on('click', (e) => {
    if (!isHost() || !S.settings) return;
    const r = S.settings.zone?.r || +$('set-radius').value;
    S.settings.zone = { lat: e.latlng.lat, lng: e.latlng.lng, r };
    saveSettings();
    drawLobbyZone(false);
  });
}

function addTiles(map) {
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
}

function drawLobbyZone(fit) {
  if (!lobbyMap) return;
  const z = S.settings?.zone;
  if (!z) {
    lobbyZone?.remove();
    lobbyZone = null;
    return;
  }
  if (!lobbyZone) lobbyZone = L.circle([z.lat, z.lng], { radius: z.r, className: 'zone-circle' }).addTo(lobbyMap);
  lobbyZone.setLatLng([z.lat, z.lng]);
  lobbyZone.setRadius(z.r);
  if (fit) lobbyMap.fitBounds(lobbyZone.getBounds(), { padding: [20, 20] });
}

let lobbyFitted = false;
let autoCentered = false;
function renderLobby() {
  if (S.screen !== 'lobby' || !S.meta) return;
  initLobbyMap();
  const host = isHost();
  const players = Object.entries(S.players).sort((a, b) => (a[1].joinedAt || 0) - (b[1].joinedAt || 0));
  const m = me();

  $('lobby-count').textContent = `(${players.length})`;
  $('lobby-players').innerHTML = players
    .map(([uid, p]) => {
      const tags = [];
      if (uid === S.meta.host) tags.push('<span class="tag">host</span>');
      if (uid === S.uid) tags.push('<span class="tag you">you</span>');
      const pref = p.pref === 'hunter' ? 'Wants hunter' : p.pref === 'runner' ? 'Wants runner' : 'Random';
      const kick = host && uid !== S.uid ? `<button class="btn ghost small" data-kick="${uid}">Remove</button>` : '';
      return `<li><span class="online ${p.online === false ? 'off' : ''}"></span><span class="pname">${esc(p.name)}</span>${tags.join('')}<span class="muted small pref">${pref}</span>${kick}</li>`;
    })
    .join('');

  for (const b of $('pref-seg').children) b.classList.toggle('on', m && (m.pref || 'random') === b.dataset.pref);

  const s = S.settings;
  if (!s) return;
  drawLobbyZone(!lobbyFitted && !!s.zone);
  if (s.zone) lobbyFitted = true;
  if (host && !s.zone && !autoCentered) {
    autoCentered = true;
    centerOnMe();
  }

  $('zone-hint').textContent = host
    ? s.zone
      ? 'Tap the map to move the zone. Runners must stay inside it.'
      : 'Tap the map to place the zone, or use "Center on me".'
    : s.zone
      ? 'Runners must stay inside this circle.'
      : 'The host is still choosing a zone.';

  if (host) fillForm(s);
  $('rules-summary').innerHTML = summaryHtml(s);

  const ready = s.zone && players.length >= MIN_PLAYERS;
  $('btn-start').disabled = !ready;
  $('btn-start').textContent = !s.zone
    ? 'Place the zone to start'
    : players.length < MIN_PLAYERS
      ? `Need ${MIN_PLAYERS}+ players`
      : `Start game (${players.length} players)`;
}

function summaryHtml(s) {
  const rows = [
    ['Hunt length', `${s.durationMin} min`],
    ['Head start', `${s.headStartMin} min`],
    ['Pings', s.pingMin ? `every ${s.pingMin} min` : 'none'],
    ['Mode', s.mode === 'infection' ? 'Infection' : 'Classic'],
    ['Zone', s.zone ? `${(s.zone.r * 2) / 1000} km across` : 'not set'],
    ['Shrinking', s.shrink ? `every ${s.shrinkEveryMin} min, down to ${(s.finalRadiusM * 2) / 1000} km` : 'off'],
    ['Locked phones', s.lockMode === 'checkin' ? 'Check in at pings' : 'Keep screen awake'],
  ];
  return rows.map(([k, v]) => `<div><span class="muted">${k}</span><b>${esc(v)}</b></div>`).join('');
}

const F = {
  duration: $('set-duration'),
  headstart: $('set-headstart'),
  ping: $('set-ping'),
  mode: $('set-mode'),
  shrink: $('set-shrink'),
  shrinkEvery: $('set-shrink-every'),
  final: $('set-final'),
  grace: $('set-grace'),
  radius: $('set-radius'),
};

function setIfIdle(el, val) {
  if (document.activeElement === el) return;
  if (el.type === 'checkbox') el.checked = !!val;
  else el.value = String(val);
}

function fillForm(s) {
  setIfIdle(F.duration, s.durationMin);
  setIfIdle(F.headstart, s.headStartMin);
  setIfIdle(F.ping, s.pingMin);
  setIfIdle(F.mode, s.mode);
  setIfIdle(F.shrink, s.shrink);
  setIfIdle(F.shrinkEvery, s.shrinkEveryMin);
  setIfIdle(F.grace, s.graceSec);
  const r = s.zone?.r || +F.radius.value;
  setIfIdle(F.radius, r);
  F.final.max = String(r);
  setIfIdle(F.final, Math.min(s.finalRadiusM, r));
  for (const el of document.querySelectorAll('input[name=lockmode]')) el.checked = el.value === s.lockMode;
  $('shrink-opts').hidden = !s.shrink;
  $('radius-label').textContent = `${(r * 2) / 1000} km across`;
  $('final-label').textContent = `${(Math.min(s.finalRadiusM, r) * 2) / 1000} km across`;
}

function readForm() {
  return {
    durationMin: +F.duration.value,
    headStartMin: +F.headstart.value,
    pingMin: +F.ping.value,
    mode: F.mode.value,
    shrink: F.shrink.checked,
    shrinkEveryMin: +F.shrinkEvery.value,
    finalRadiusM: Math.min(+F.final.value, S.settings?.zone?.r || +F.radius.value),
    lockMode: document.querySelector('input[name=lockmode]:checked')?.value || 'awake',
    graceSec: +F.grace.value,
  };
}

const writeSettings = debounce(async () => {
  if (!isHost() || !S.settings) return;
  const s = S.settings;
  try {
    await set(roomRef('settings'), { ...s, zone: s.zone ? await seal(S.key, s.zone) : null });
  } catch (e) {
    toast('Could not save settings: ' + (e.code || e.message), 'bad');
  }
}, 300);

function saveSettings() {
  if (!S.settings) return;
  Object.assign(S.settings, readForm());
  writeSettings();
  renderLobby();
}

for (const el of Object.values(F)) {
  if (el === F.radius) continue;
  el.addEventListener('change', saveSettings);
  el.addEventListener('input', () => {
    if (el.type === 'range') saveSettings();
  });
}
for (const el of document.querySelectorAll('input[name=lockmode]')) el.addEventListener('change', saveSettings);
F.radius.addEventListener('input', () => {
  if (!S.settings) return;
  const r = +F.radius.value;
  if (S.settings.zone) S.settings.zone.r = r;
  saveSettings();
  drawLobbyZone(false);
});

function centerOnMe() {
  if (!navigator.geolocation) return toast('Location is not available on this device.', 'bad');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const ll = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      lobbyMap?.setView([ll.lat, ll.lng], 15);
      if (isHost() && S.settings) {
        S.settings.zone = { ...ll, r: S.settings.zone?.r || +F.radius.value };
        saveSettings();
        drawLobbyZone(true);
      }
    },
    (err) => toast('Could not get your location: ' + err.message, 'bad'),
    { enableHighAccuracy: true, timeout: 15000 },
  );
}
$('btn-zone-me').onclick = centerOnMe;

$('pref-seg').onclick = (e) => {
  const pref = e.target.closest('button')?.dataset.pref;
  if (!pref) return;
  update(roomRef(`players/${S.uid}`), { pref }).catch((err) => toast(err.message, 'bad'));
};

$('lobby-players').onclick = (e) => {
  const uid = e.target.closest('[data-kick]')?.dataset.kick;
  if (!uid) return;
  if (!confirm(`Remove ${nameOf(uid)} from the game?`)) return;
  remove(roomRef(`players/${uid}`)).catch((err) => toast(err.message, 'bad'));
};

$('btn-invite').onclick = showInvite;
function showInvite() {
  const link = inviteLink();
  let qrSvg = '';
  try {
    const qr = qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    qrSvg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  } catch {}
  openSheet(`
    <h2>Invite friends</h2>
    <p class="muted small">Anyone with this link can join and decrypt the game, so share it only with your group.</p>
    <div class="qr">${qrSvg}</div>
    <input class="linkbox" readonly value="${esc(link)}">
    <div class="row">
      <button class="btn" data-act="copy">Copy link</button>
      ${navigator.share ? '<button class="btn primary" data-act="share">Share…</button>' : ''}
    </div>
    <button class="btn ghost" data-act="close">Done</button>`, {
    copy: async () => {
      try {
        await navigator.clipboard.writeText(link);
        toast('Link copied');
      } catch {
        document.querySelector('.linkbox').select();
      }
    },
    share: () => navigator.share({ title: 'Join my Hideout game', url: link }).catch(() => {}),
  });
}

$('btn-leave-lobby').onclick = leaveRoom;
$('btn-leave-results').onclick = leaveRoom;

async function leaveRoom() {
  if (isHost()) {
    if (!confirm('Close this game for everyone? All game data will be deleted.')) return;
    const id = S.roomId;
    const whole = roomRef();
    leaveLocal();
    await remove(whole).catch(() => {});
    const hosted = JSON.parse(store.getItem('hosted') || '[]').filter((r) => r.id !== id);
    store.setItem('hosted', JSON.stringify(hosted));
    return;
  }
  if (!confirm('Leave this game?')) return;
  const refs = [roomRef(`live/${S.uid}`), roomRef(`exposed/${S.uid}`)];
  const mine = roomRef(`players/${S.uid}`);
  leaveLocal();
  await Promise.all(refs.map((r) => remove(r).catch(() => {})));
  await remove(mine).catch(() => {});
}

// ---------------------------------------------------------------- start / reset

$('btn-start').onclick = async () => {
  if (!isHost() || !S.settings?.zone) return;
  $('btn-start').disabled = true;
  try {
    const players = Object.entries(S.players).map(([uid, p]) => ({ uid, pref: p.pref }));
    const seed = crypto.getRandomValues(new Uint32Array(1))[0];
    const roles = assignRoles(players, mulberry32(seed ^ 0x9e3779b9));
    const s = { ...S.settings, ...readForm() };
    const rules = { ...s, zone: await seal(S.key, s.zone) };
    const u = {
      'meta/status': 'running',
      settings: rules,
      game: { startAt: serverNow() + 6000, seed, rules },
      result: null,
      pings: null,
      live: null,
      exposed: null,
      chat: null,
      events: null,
    };
    for (const { uid } of players) {
      u[`players/${uid}/role`] = roles[uid];
      u[`players/${uid}/status`] = 'active';
      u[`players/${uid}/tagAt`] = null;
      u[`players/${uid}/taggedBy`] = null;
      u[`players/${uid}/infected`] = null;
    }
    await update(roomRef(), u);
  } catch (e) {
    toast('Could not start: ' + (e.code || e.message), 'bad');
  } finally {
    $('btn-start').disabled = false;
  }
};

$('btn-again').onclick = async () => {
  if (!isHost()) return;
  const u = { 'meta/status': 'lobby', game: null, result: null, pings: null, live: null, exposed: null, chat: null, events: null };
  for (const uid of Object.keys(S.players)) {
    for (const f of ['role', 'status', 'tagAt', 'taggedBy', 'infected']) u[`players/${uid}/${f}`] = null;
  }
  await update(roomRef(), u).catch((e) => toast(e.message, 'bad'));
};

// ---------------------------------------------------------------- game: location

let geoWatch = null;
function startGeo() {
  if (geoWatch !== null || !navigator.geolocation) return;
  geoWatch = navigator.geolocation.watchPosition(
    (pos) => {
      if (S.devPinned) return;
      onFix({ lat: pos.coords.latitude, lng: pos.coords.longitude, acc: Math.round(pos.coords.accuracy) });
    },
    (err) => {
      if (err.code === err.PERMISSION_DENIED) setBanner('Location permission is off. Turn it on for this site to play.', 'bad', 'geo');
    },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 },
  );
}
function stopGeo() {
  if (geoWatch !== null) navigator.geolocation.clearWatch(geoWatch);
  geoWatch = null;
}

function onFix(p) {
  S.myPos = { ...p, t: Date.now() };
  if (bannerKey === 'geo') setBanner(null);
  pushLive();
  renderGame();
}

function freshPos(maxAgeMs = 20000) {
  if (S.myPos && Date.now() - S.myPos.t < maxAgeMs) return Promise.resolve(S.myPos);
  if (DEV && S.devPinned && S.myPos) return Promise.resolve(S.myPos);
  return new Promise((res, rej) =>
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const p = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: Math.round(pos.coords.accuracy), t: Date.now() };
        S.myPos = p;
        res(p);
      },
      rej,
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 10000 },
    ),
  );
}

async function pushLive(force = false) {
  const m = me();
  if (!m || !S.myPos || !S.game || S.result || m.status !== 'active') return;
  const t = Date.now();
  if (!force && t - S.lastLiveAt < LIVE_EVERY_MS) return;
  S.lastLiveAt = t;
  const loc = { lat: S.myPos.lat, lng: S.myPos.lng, acc: S.myPos.acc };
  const d = await seal(S.key, loc);
  set(roomRef(`live/${S.uid}`), { d, at: serverTimestamp() }).catch(() => {});
  if (S.exposedReason) set(roomRef(`exposed/${S.uid}`), { d, at: serverTimestamp(), reason: S.exposedReason }).catch(() => {});
}

async function setExposed(reason) {
  if (S.exposedReason === reason) return;
  const first = !S.exposedReason;
  S.exposedReason = reason;
  push(roomRef('events'), { type: reason === 'sos' ? 'sos' : 'exposed', uid: S.uid, at: serverTimestamp() }).catch(() => {});
  if (first || reason === 'sos') {
    if (!S.myPos) {
      try {
        await freshPos();
      } catch {}
    }
    if (S.myPos) {
      const d = await seal(S.key, { lat: S.myPos.lat, lng: S.myPos.lng, acc: S.myPos.acc });
      set(roomRef(`exposed/${S.uid}`), { d, at: serverTimestamp(), reason }).catch(() => {});
    }
  }
}
function clearExposed() {
  S.exposedReason = null;
  remove(roomRef(`exposed/${S.uid}`)).catch(() => {});
}

// ---------------------------------------------------------------- game: rules engine (runs on every phone)

function phaseAt(t) {
  if (!S.T) return 'none';
  if (S.result) return 'over';
  if (t < S.T.startAt) return 'countdown';
  if (t < S.T.huntAt) return 'headstart';
  if (t < S.T.endAt) return 'hunt';
  return 'over';
}
const isActiveRunner = () => me()?.role === 'runner' && me()?.status === 'active';
const activeRunners = () => Object.entries(S.players).filter(([, p]) => p.role === 'runner' && p.status === 'active');

function pingInfo(t) {
  const P = (S.game?.rules.pingMin || 0) * 60000;
  if (!P || !S.T) return null;
  const { huntAt, endAt } = S.T;
  const k = t >= huntAt ? Math.floor((t - huntAt) / P) : -1;
  const nextAt = huntAt + (k + 1) * P;
  return { P, k, pingAt: k >= 0 ? huntAt + k * P : null, nextAt: nextAt < endAt ? nextAt : null };
}

function myLastPingK() {
  let best = -1;
  for (const [k, byUid] of Object.entries(S.pings)) if (byUid[S.uid] && +k > best) best = +k;
  return best;
}

async function submitPing(k) {
  if (S.pingBusy !== null) return;
  S.pingBusy = k;
  try {
    const pos = await freshPos();
    const pi = pingInfo(serverNow());
    const pingAt = S.T.huntAt + k * pi.P;
    const late = Math.max(0, Math.round((serverNow() - pingAt) / 1000));
    const d = await seal(S.key, { lat: pos.lat, lng: pos.lng, acc: pos.acc });
    await set(roomRef(`pings/${k}/${S.uid}`), { d, at: serverTimestamp(), late });
    S.pingFailedK = null;
    if (late > S.game.rules.graceSec) alertUser(`Ping sent ${fmt(late * 1000)} late. Hunters can see that.`, { kind: 'warn' });
    else alertUser('Pinged! Hunters now see where you are.', { freq: 440, vib: [80, 60, 80] });
  } catch (e) {
    S.pingFailedK = k;
    toast('Could not send your ping: ' + (e.message || e.code), 'bad');
  } finally {
    S.pingBusy = null;
    renderGame();
  }
}

async function tagMe(by, reason) {
  if (S.tagging || !isActiveRunner()) return;
  S.tagging = true;
  const infection = S.game.rules.mode === 'infection';
  try {
    const u = infection
      ? { role: 'hunter', infected: true, tagAt: serverTimestamp(), taggedBy: by || null }
      : { status: 'out', tagAt: serverTimestamp(), taggedBy: by || null };
    await update(roomRef(`players/${S.uid}`), u);
    push(roomRef('events'), { type: 'tag', uid: S.uid, by: by || null, reason, infected: infection || null, at: serverTimestamp() });
    remove(roomRef(`live/${S.uid}`)).catch(() => {});
    if (S.exposedReason === 'zone') clearExposed();
    S.outsideSince = null;
    if (reason === 'zone') alertUser('You were outside the zone too long and are tagged.', { kind: 'bad', vib: 500 });
    else toast(infection ? "You're a hunter now. Go get them." : "You're out. You can now watch everyone live.");
  } catch (e) {
    toast('Could not record the tag: ' + (e.code || e.message), 'bad');
  } finally {
    S.tagging = false;
  }
}

function checkZone(t, phase) {
  if (!isActiveRunner() || phase !== 'hunt' || !S.myPos || Date.now() - S.myPos.t > 60000) {
    if (!isActiveRunner()) S.outsideSince = null;
    return;
  }
  const z = zoneAt(S.stages, t).current;
  const inside = insideZone(S.myPos, z, Math.min(S.myPos.acc || 0, 30));
  if (inside) {
    if (S.outsideSince !== null) {
      S.outsideSince = null;
      if (S.exposedReason === 'zone') clearExposed();
      toast('Back inside the zone.');
    }
    return;
  }
  if (S.outsideSince === null) {
    S.outsideSince = t;
    alertUser('You left the zone! Get back in.', { kind: 'bad', freq: 1000, times: 2, vib: [200, 100, 200] });
  }
  const out = t - S.outsideSince;
  if (out >= AUTO_TAG_AFTER_MS) tagMe(null, 'zone');
  else if (out >= EXPOSE_AFTER_MS && !S.exposedReason) setExposed('zone');
}

function checkWin(t, phase) {
  if (S.result || !S.game || phase === 'countdown' || phase === 'none') return;
  if (!Object.values(S.players).some((p) => p.role)) return; // roles not assigned yet
  const free = activeRunners().length;
  let result = null;
  if (t >= S.T.endAt) result = free ? { winner: 'runners', reason: 'time' } : { winner: 'hunters', reason: 'caught' };
  else if (free === 0) result = { winner: 'hunters', reason: 'caught' };
  if (!result) return;
  writeResult({ ...result, free, at: Math.min(t, S.T.endAt) });
}

function writeResult(res) {
  runTransaction(roomRef('result'), (cur) => (cur ? undefined : res)).catch(() => {});
}

function tick() {
  if (!S.roomId || !S.game || !S.T || S.screen !== 'game') {
    if (S.screen === 'lobby' && S.meta?.status === 'running') route();
    return;
  }
  const t = serverNow();
  const phase = phaseAt(t);
  const m = me();

  if (phase !== S.lastPhase) {
    if (S.lastPhase !== null) {
      if (phase === 'headstart') alertUser(m?.role === 'runner' ? 'Go! Hide inside the zone.' : 'Runners are hiding. Stay put.', { freq: 700, times: 2 });
      if (phase === 'hunt') alertUser('The hunt is on!', { freq: 880, times: 3, vib: [200, 100, 200, 100, 400] });
    }
    S.lastPhase = phase;
  }

  // Zone stage changes and warnings
  const stageIdx = S.stages.findLastIndex((s) => s.at <= t);
  if (stageIdx > S.lastStageIdx) {
    if (S.lastStageIdx >= 0 && phase === 'hunt') alertUser('The zone just shrank.', { freq: 600, times: 2 });
    S.lastStageIdx = stageIdx;
  }
  const next = S.stages[stageIdx + 1];
  if (next && next.at - t <= 60000 && S.warnedStage !== stageIdx + 1 && phase === 'hunt') {
    S.warnedStage = stageIdx + 1;
    alertUser('Zone shrinks in 1 minute. Check the dashed circle.', { freq: 760, kind: 'warn' });
  }

  // Runner duties: pings + zone
  if (isActiveRunner() && phase === 'hunt') {
    const pi = pingInfo(t);
    if (pi && pi.k >= 0 && pi.k > myLastPingK() && S.pingBusy === null && S.pingFailedK !== pi.k) submitPing(pi.k);
  }
  checkZone(t, phase);
  checkWin(t, phase);

  // Keep live position fresh even when standing still
  if (Date.now() - S.lastLiveAt > 20000) pushLive(true);

  // Retry any denied live/chat listeners every ~10 s
  if (Math.floor(t / 1000) % 10 === 0) refreshSubs();

  renderHud(t, phase);
  renderGame();
}

// ---------------------------------------------------------------- game: map + HUD

let gameMap = null;
const mk = new Map();
const circles = new Map();

function initGameMap() {
  if (gameMap) return;
  gameMap = L.map('game-map', { zoomControl: false }).setView([30, 0], 2);
  addTiles(gameMap);
  gameMap.on('click', (e) => {
    if (!DEV) return;
    S.devPinned = true;
    onFix({ lat: e.latlng.lat, lng: e.latlng.lng, acc: 5 });
    pushLive(true);
  });
}

function fitZone() {
  if (!gameMap || !S.stages) return;
  const z = S.stages[0];
  const c = L.circle([z.lat, z.lng], { radius: z.r });
  c.addTo(gameMap);
  gameMap.fitBounds(c.getBounds(), { padding: [30, 30] });
  c.remove();
}

function icon(cls, html) {
  return L.divIcon({ className: 'mk', html: `<div class="pin ${cls}">${html}</div>`, iconSize: null });
}
function upsertMarker(id, p, cls, html) {
  const key = cls + '|' + html;
  let m = mk.get(id);
  if (!m) {
    m = L.marker([p.lat, p.lng], { icon: icon(cls, html), keyboard: false, interactive: false }).addTo(gameMap);
    m._key = key;
    mk.set(id, m);
  } else {
    m.setLatLng([p.lat, p.lng]);
    if (m._key !== key) {
      m.setIcon(icon(cls, html));
      m._key = key;
    }
  }
  m._seen = true;
}
function upsertCircle(id, p, r, cls) {
  let c = circles.get(id);
  if (!c) {
    c = L.circle([p.lat, p.lng], { radius: r, className: cls, interactive: false }).addTo(gameMap);
    circles.set(id, c);
  } else {
    c.setLatLng([p.lat, p.lng]);
    c.setRadius(r);
  }
  c._seen = true;
}

const initial = (n) => esc((n || '?').trim().charAt(0).toUpperCase());

function renderGame() {
  if (S.screen !== 'game' || !gameMap || !S.stages) return;
  const t = serverNow();
  const m = me();
  if (!m) return;
  const meOut = m.status === 'out';
  for (const x of mk.values()) x._seen = false;
  for (const x of circles.values()) x._seen = false;

  // Zone
  const { current, next } = zoneAt(S.stages, t);
  upsertCircle('zone', current, current.r, 'zone-circle');
  if (next) upsertCircle('zone-next', next, next.r, 'zone-next');

  // Me
  if (S.myPos) {
    upsertCircle('me-acc', S.myPos, Math.max(5, S.myPos.acc || 5), 'acc-circle');
    upsertMarker('me', S.myPos, 'me ' + (meOut ? 'out' : m.role), '');
  }

  // Teammates live (rules already hide the other team; filter again client-side)
  for (const [uid, loc] of Object.entries(S.live)) {
    const p = S.players[uid];
    if (!p || uid === S.uid || p.status === 'out') continue;
    if (!(meOut || p.role === m.role)) continue;
    const stale = t - (loc.at || 0) > 60000;
    upsertMarker('live-' + uid, loc, `${p.role} ${stale ? 'stale' : ''}`, `${initial(p.name)}<span class="lbl">${esc(p.name)}${stale ? ' · ' + ago(t - loc.at) : ''}</span>`);
  }

  // Pings (hunters and spectators)
  if (m.role === 'hunter' || meOut) {
    const pi = pingInfo(t);
    const grace = (S.game.rules.graceSec || 60) * 1000;
    for (const [uid, p] of activeRunners()) {
      let best = null;
      let bestK = -1;
      for (const [k, byUid] of Object.entries(S.pings)) if (byUid[uid] && +k > bestK) [best, bestK] = [byUid[uid], +k];
      if (!best) continue;
      const missed = pi && pi.k > bestK && t - pi.pingAt > grace;
      const late = best.late > S.game.rules.graceSec;
      const note = missed ? 'missed ping' : late ? `late ${fmt(best.late * 1000)}` : ago(t - (best.at || t));
      upsertMarker('ping-' + uid, best, `ping ${missed || late ? 'warn' : ''}`, `${initial(p.name)}<span class="lbl">${esc(p.name)} · ${note}</span>`);
    }
  }

  // Exposed (zone breakers, emergencies): everyone sees these
  for (const [uid, loc] of Object.entries(S.exposed)) {
    const p = S.players[uid];
    if (!p || uid === S.uid) continue;
    const label = loc.reason === 'sos' ? 'NEEDS HELP' : 'outside zone';
    upsertMarker('exp-' + uid, loc, `exposed ${loc.reason}`, `${initial(p.name)}<span class="lbl">${esc(p.name)} · ${label}</span>`);
  }

  for (const [id, x] of mk) if (!x._seen) (x.remove(), mk.delete(id));
  for (const [id, x] of circles) if (!x._seen) (x.remove(), circles.delete(id));

  // Buttons
  const phase = phaseAt(t);
  const inPlay = phase === 'headstart' || phase === 'hunt';
  $('btn-tagged').hidden = !(isActiveRunner() && inPlay);
  const piNow = pingInfo(t);
  $('btn-checkin').hidden = !(isActiveRunner() && phase === 'hunt' && piNow && S.pingFailedK === piNow.k);
  $('btn-pocket').hidden = S.game.rules.lockMode !== 'awake';
  $('btn-chat').disabled = false;
}

let bannerKey = null;
function setBanner(text, kind = '', key = null) {
  const b = $('hud-banner');
  if (!text) {
    b.hidden = true;
    bannerKey = null;
    return;
  }
  b.hidden = false;
  b.className = 'banner ' + kind;
  b.textContent = text;
  bannerKey = key;
}

function renderHud(t, phase) {
  const m = me();
  if (!m || !S.T) return;
  const role = m.status === 'out' ? 'out' : m.role;
  const chip = $('hud-role');
  chip.className = 'role-chip ' + role;
  chip.textContent = role === 'out' ? 'Out · spectating' : m.infected ? 'Hunter (infected)' : role === 'hunter' ? 'Hunter' : 'Runner';

  const labels = { countdown: 'Starting in', headstart: 'Head start', hunt: 'Hunt ends in', over: "Time's up" };
  const until = { countdown: S.T.startAt, headstart: S.T.huntAt, hunt: S.T.endAt, over: t };
  $('hud-phase').textContent = labels[phase] || '';
  $('hud-time').textContent = fmt(until[phase] - t);
  $('pocket-time').textContent = `${labels[phase] || ''} ${fmt(until[phase] - t)}`;

  // Ping line
  const pi = pingInfo(t);
  const checkin = S.game.rules.lockMode === 'checkin';
  let line = '';
  if (!pi) line = 'No pings this round';
  else if (pi.nextAt) {
    const when = fmt(pi.nextAt - t);
    if (role === 'runner') line = checkin ? `Next check-in in ${when} (at ${clockTime(pi.nextAt)}). Set a timer!` : `You get pinged in ${when}`;
    else line = `Next ping in ${when}`;
  } else line = 'No more pings this round';
  if (role !== 'runner' && pi && pi.pingAt) {
    line += ` · last ping ${ago(t - pi.pingAt)}`;
    if (t - pi.pingAt > S.game.rules.graceSec * 1000) {
      const missing = activeRunners().filter(([uid]) => !S.pings[pi.k]?.[uid]).length;
      if (missing) line += ` · ${missing} missed it`;
    }
  }
  $('hud-ping').textContent = line;

  // Banner, highest priority first
  if (bannerKey === 'geo') return;
  const zones = zoneAt(S.stages, t);
  if (S.exposedReason === 'sos') return setBanner('Emergency sharing is on. Everyone can see you. Stop it from the menu.', 'bad', 'sos');
  if (isActiveRunner() && S.outsideSince !== null) {
    const out = t - S.outsideSince;
    return setBanner(
      out < EXPOSE_AFTER_MS
        ? `Outside the zone! Hunters see you in ${fmt(EXPOSE_AFTER_MS - out)}`
        : `Hunters can see you! Auto-tagged in ${fmt(AUTO_TAG_AFTER_MS - out)}`,
      'bad',
      'zone',
    );
  }
  if (phase === 'headstart' && role === 'hunter') return setBanner('Stay put. Runners are hiding.', 'warn', 'wait');
  if (phase === 'headstart' && isActiveRunner() && S.myPos && !insideZone(S.myPos, zones.current, 30))
    return setBanner('Get inside the zone before the hunt starts.', 'warn', 'inzone');
  if (zones.next && phase === 'hunt' && zones.next.at - t <= 120000)
    return setBanner(`Zone shrinks in ${fmt(zones.next.at - t)}`, 'warn', 'shrink');
  setBanner(null);
}

$('btn-recenter').onclick = () => {
  if (S.myPos) gameMap.setView([S.myPos.lat, S.myPos.lng], Math.max(gameMap.getZoom(), 16));
  else fitZone();
};

// ---------------------------------------------------------------- game: actions

$('btn-tagged').onclick = () => {
  const hunters = Object.entries(S.players).filter(([, p]) => p.role === 'hunter');
  openSheet(
    `<h2>Got tagged?</h2>
     <p class="muted small">Only confirm if a hunter really tagged you. Who got you?</p>
     <div class="pick">${hunters.map(([uid, p]) => `<button class="btn" data-act="by" data-uid="${uid}">${esc(p.name)}</button>`).join('')}
       <button class="btn" data-act="by" data-uid="">Not sure</button></div>
     <button class="btn ghost" data-act="close">Cancel, I'm still free</button>`,
    {
      by: (el) => {
        closeSheet();
        tagMe(el.dataset.uid || null, 'tagged');
      },
    },
  );
};

$('btn-checkin').onclick = () => {
  S.pingFailedK = null;
  const pi = pingInfo(serverNow());
  if (pi && pi.k >= 0) submitPing(pi.k);
};

$('btn-menu').onclick = () => {
  const m = me();
  const players = Object.entries(S.players)
    .map(([uid, p]) => {
      const st = p.status === 'out' ? 'out' : p.role;
      return `<li><span class="online ${p.online === false ? 'off' : ''}"></span><span class="pname">${esc(p.name)}${uid === S.uid ? ' (you)' : ''}</span><span class="tag ${st}">${st}${p.infected ? ' · infected' : ''}</span></li>`;
    })
    .join('');
  const lock =
    S.game.rules.lockMode === 'checkin'
      ? 'Check-in mode: you can lock your phone. Open the app at each ping so your location gets sent.'
      : 'Awake mode: keep this page open. Use pocket mode (☾) to black out the screen and save battery.';
  openSheet(
    `<h2>Game</h2>
     <ul class="players compact">${players}</ul>
     <p class="muted small">${lock}</p>
     ${S.exposedReason === 'sos'
       ? '<button class="btn" data-act="sosoff">Stop emergency sharing</button>'
       : '<button class="btn danger" data-act="sos">Emergency: show my location to everyone</button>'}
     ${isHost() ? '<button class="btn" data-act="end">End round for everyone</button>' : ''}
     <button class="btn ghost" data-act="leave">Leave game</button>
     <button class="btn ghost" data-act="close">Close</button>`,
    {
      sos: () => {
        if (!confirm('Show your live location to every player until you turn it off?')) return;
        closeSheet();
        setExposed('sos');
      },
      sosoff: () => {
        closeSheet();
        clearExposed();
      },
      end: () => {
        if (!confirm('End the round now?')) return;
        closeSheet();
        const free = activeRunners().length;
        writeResult({ winner: free ? 'runners' : 'hunters', reason: 'host', free, at: serverNow() });
      },
      leave: () => {
        closeSheet();
        leaveRoom();
      },
    },
  );
  void m;
};

// Pocket mode
let lastTap = 0;
$('btn-pocket').onclick = () => {
  $('pocket').hidden = false;
  acquireWake();
};
$('pocket').addEventListener('click', () => {
  const t = Date.now();
  if (t - lastTap < 400) $('pocket').hidden = true;
  lastTap = t;
});

// Wake lock (awake mode only)
let wake = null;
async function acquireWake() {
  if (!S.game || S.result || S.game.rules.lockMode !== 'awake' || document.hidden) return;
  if (wake || !navigator.wakeLock) return;
  try {
    wake = await navigator.wakeLock.request('screen');
    wake.addEventListener('release', () => (wake = null));
  } catch {
    // Not fatal: some browsers refuse without a recent tap
  }
}
function releaseWake() {
  wake?.release().catch(() => {});
  wake = null;
}
document.addEventListener('click', () => {
  if (S.screen === 'game') acquireWake();
});

// ---------------------------------------------------------------- chat

$('btn-chat').onclick = () => {
  $('drawer').hidden = false;
  S.seenChat = Date.now() + S.offset;
  $('chat-dot').hidden = true;
  renderChat();
};
$('btn-close-drawer').onclick = () => ($('drawer').hidden = true);

function renderChat() {
  const m = me();
  if (!m) return;
  const all = Object.values(S.chat).flat().sort((a, b) => a.at - b.at);
  const meOut = m.status === 'out';
  $('drawer-title').textContent = meOut ? 'All chat (spectating)' : m.role === 'hunter' ? 'Hunter chat' : 'Runner chat';
  $('chat-input').disabled = meOut;
  $('chat-input').placeholder = meOut ? "You're out. Spectators can read but not send." : 'Message your team';
  $('chat-list').innerHTML = all
    .map(
      (c) =>
        `<li class="${c.uid === S.uid ? 'mine' : ''}"><b>${esc(nameOf(c.uid))}${meOut ? ` <span class="tag ${c.team}">${c.team}</span>` : ''}</b><span>${esc(c.text)}</span><time>${c.at ? clockTime(c.at) : ''}</time></li>`,
    )
    .join('');
  const list = $('chat-list');
  list.scrollTop = list.scrollHeight;
  const newest = all.length ? all[all.length - 1] : null;
  if (newest && newest.uid !== S.uid && newest.at > S.seenChat) {
    if ($('drawer').hidden) {
      $('chat-dot').hidden = false;
      beep(1200, 60);
    } else S.seenChat = newest.at;
  }
}

$('chat-form').onsubmit = async (e) => {
  e.preventDefault();
  const m = me();
  const text = $('chat-input').value.trim().slice(0, 300);
  if (!text || !m || m.status !== 'active') return;
  $('chat-input').value = '';
  try {
    await push(roomRef(`chat/${m.role}`), { uid: S.uid, d: await seal(S.key, text), at: serverTimestamp() });
  } catch (err) {
    toast('Message failed: ' + (err.code || err.message), 'bad');
  }
};

// ---------------------------------------------------------------- results

function renderResults() {
  const r = S.result;
  if (!r || !S.T) return;
  const m = me();
  const iWon = m && ((r.winner === 'hunters' && m.role === 'hunter') || (r.winner === 'runners' && m.role === 'runner' && m.status === 'active'));
  $('res-title').textContent = r.winner === 'hunters' ? 'Hunters win' : 'Runners win';
  $('res-title').className = 'result-title ' + r.winner;
  $('res-kicker').textContent = m ? (iWon ? 'You won!' : 'Round over') : 'Round over';
  const huntMs = (r.at || S.T.endAt) - S.T.huntAt;
  $('res-sub').textContent =
    r.reason === 'caught'
      ? `Every runner was caught ${fmt(huntMs)} into the hunt.`
      : r.reason === 'time'
        ? `${r.free} runner${r.free === 1 ? '' : 's'} stayed free until time ran out.`
        : 'The host ended the round.';

  const rel = (at) => {
    const d = at - S.T.huntAt;
    return (d < 0 ? '-' : '+') + fmt(Math.abs(d));
  };
  const items = [
    { at: S.T.startAt, text: 'Runners started hiding' },
    { at: S.T.huntAt, text: 'Hunt began' },
  ];
  for (const e of S.events) {
    if (!e.at) continue;
    const who = esc(nameOf(e.uid));
    if (e.type === 'tag')
      items.push({
        at: e.at,
        text:
          e.reason === 'zone'
            ? `${who} was tagged for staying outside the zone`
            : `${who} was ${e.infected ? 'infected' : 'tagged'}${e.by ? ' by ' + esc(nameOf(e.by)) : ''}`,
      });
    if (e.type === 'exposed') items.push({ at: e.at, text: `${who} left the zone and was revealed` });
    if (e.type === 'sos') items.push({ at: e.at, text: `${who} used emergency sharing` });
  }
  items.push({ at: r.at || S.T.endAt, text: 'Round over' });
  items.sort((a, b) => a.at - b.at);
  $('res-timeline').innerHTML = items.map((i) => `<li><time>${rel(i.at)}</time><span>${i.text}</span></li>`).join('');
}

// ---------------------------------------------------------------- sheet (modal)

let sheetActions = {};
function openSheet(html, actions = {}) {
  $('sheet-card').innerHTML = html;
  sheetActions = actions;
  $('sheet').hidden = false;
}
function closeSheet() {
  $('sheet').hidden = true;
  sheetActions = {};
}
$('sheet').addEventListener('click', (e) => {
  if (e.target === $('sheet')) return closeSheet();
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'close') return closeSheet();
  sheetActions[act]?.(el);
});

boot();
