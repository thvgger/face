import { Human } from '/node_modules/@vladmandic/human/dist/human.esm.js';

// Only the face pipeline is needed: detector -> mesh (alignment) -> faceres (embedding).
// Anti-spoof and liveness are cheap extras that flag photos/screens held up to the camera.
const human = new Human({
  modelBasePath: '/node_modules/@vladmandic/human/models/',
  backend: 'webgl',
  face: {
    enabled: true,
    detector: { rotation: true, maxDetected: 10, minConfidence: 0.3 },
    mesh: { enabled: true },
    iris: { enabled: false },
    attention: { enabled: false },
    emotion: { enabled: false },
    description: { enabled: true },
    antispoof: { enabled: true },
    liveness: { enabled: true },
  },
  body: { enabled: false },
  hand: { enabled: false },
  object: { enabled: false },
  gesture: { enabled: false },
  segmentation: { enabled: false },
});

const MIN_FACE_PX = 90;        // faces smaller than this give poor embeddings
const MIN_FACE_SCORE = 0.6;
const MIN_ANGLED_FACE_SCORE = 0.5; // detector confidence drops a little on turned heads
const ARRIVE_HITS = 3;         // matches needed within ARRIVE_WINDOW_MS to count as "arrived"
const ARRIVE_WINDOW_MS = 1500;
const LEAVE_AFTER_MS = 4000;
const HERE_NOW_MS = 1500;
const IDENTIFY_FRAMES = 10;    // frames averaged before deciding who someone is
const RESULT_TIMEOUT_MS = 15000; // result screens go back home on their own, kiosk-style
const QUICK_SAMPLES = 5;       // quick registration: straight-on samples to keep
const QUICK_EVERY = 3;         // ...one every few frames, so they aren't all the same frame
const NEXT_PERSON_MS = 2000;   // batch mode: pause on the check mark before the next name
// Sign-in liveness. Up to three checks (each can be turned off in Admin), all passed before the
// name is shown:
//  1. Anti-spoof: Human's anti-spoof ("real") and liveness ("live") models must pass on average.
//  2. Screen flash: the screen shows a random colour sequence and the face must pick up each colour.
//     A face lit by the screen does; a video replayed on a phone, or a feed injected through a
//     virtual camera, doesn't.
//  3. Moves: a random sequence of turn left / turn right / open mouth, chosen by the server.
//     A pre-recorded video can't know the order. (Blinks were tried and dropped: too unreliable.)
const LIVENESS_MIN = 0.5;      // minimum average real/live score over the identify frames
const FLASH_MS = 500;          // per colour: 2 changes a second, under WCAG's 3-flashes-a-second limit
const FLASH_LEAD_MS = 700;     // time to read "hold still" before the first colour
const FLASH_SETTLE_MS = 250;   // skip the start of each colour (screen + camera latency)
const FLASH_MIN_CORR = 0.5;    // how closely the face's colour changes follow the flashes (-1..1)
const FLASH_MIN_SHIFT = 0.004; // ...and how big they must be, in chromaticity (r/(r+g+b) etc.)
const FLASH_TRIES = 3;         // re-runs allowed when too few frames were measured
const STEP_TIMEOUT_MS = 5000;  // time allowed for each move
const NOT_READY_HINT_MS = 1500; // still not facing the camera this long into a move: say so
const TURN_YAW = 0.3;          // radians from straight-on that count as a deliberate turn (~17°)
const TURN_NEUTRAL = 0.15;     // ...and within this counts as facing the camera again (~9°)
const MOUTH_OPEN = 0.06;       // lip gap (fraction of face height) above normal that counts as open...
const MOUTH_NEUTRAL = 0.03;    // ...and below this counts as closed again
const LOST_FRAMES = 5;         // face out of view this long during the checks: start sign-in over

const $ = (id) => document.getElementById(id);
const video = $('video');
const overlay = $('overlay');
const ctx = overlay.getContext('2d');

// ---------- storage ----------

const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      log(`Could not save: ${escapeHtml(err.message)}`);
    }
  },
};

/** @type {{ id: string, name: string, samples: number[][], added: number, visits?: number, lastVisit?: number }[]} */
let people = store.get('faceid.people', []);
// Human normalises similarity so ~0.5+ is a match. On Human's sample photos, different people
// peaked at 0.43; the same person across years scored 0.32-0.42, so enroll from the camera.
let threshold = store.get('faceid.threshold', 0.5);
let fullScan = store.get('faceid.fullScan', false); // two-pass head-roll circle instead of quick capture
let batch = store.get('faceid.batch', true);         // after registering, go straight to the next name
// Which sign-in liveness checks run (Admin → Sign-in checks). Settings from older versions carry over.
const legacyOn = store.get('faceid.liveness', true) !== false;
const checks = {
  antispoof: legacyOn,
  flash: legacyOn && store.get('faceid.flash', true) !== false,
  moves: legacyOn,
  turns: true,
  mouth: true,
  ...store.get('faceid.checks', {}),
};
let autoZoom = store.get('faceid.autoZoom', false); // circle follows the face, instead of a fixed view
const registeredThisSession = [];

const allowedMoves = () => (checks.moves
  ? [...(checks.turns ? ['left', 'right'] : []), ...(checks.mouth ? ['mouth'] : [])]
  : []);
const needsChallenge = () => checks.flash || allowedMoves().length > 0;

// Flattened view of every stored sample, rebuilt whenever `people` changes.
let descriptors = [];
let owners = [];
function savePeople() {
  store.set('faceid.people', people);
  descriptors = [];
  owners = [];
  for (const p of people) {
    for (const s of p.samples) {
      descriptors.push(s);
      owners.push(p);
    }
  }
  renderPeople();
  renderHome();
}

const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

function createPerson(name, samples) {
  const person = { id: crypto.randomUUID(), name, samples, added: Date.now(), visits: 0 };
  people.push(person);
  savePeople();
  log(`Registered <b>${escapeHtml(name)}</b> (${plural(samples.length, 'sample')})`);
  return person;
}

function addToPerson(person, samples) {
  person.samples.push(...samples);
  savePeople();
  log(`Added ${plural(samples.length, 'sample')} to <b>${escapeHtml(person.name)}</b>`);
  return person;
}

// Photo enrollment and import merge by name; camera registration goes by face instead.
function addSamples(name, samples) {
  const existing = people.find((p) => p.name.toLowerCase() === name.toLowerCase());
  return existing ? addToPerson(existing, samples) : createPerson(name, samples);
}

function recordVisit(person) {
  person.visits = (person.visits || 0) + 1;
  person.lastVisit = Date.now();
  savePeople();
  log(`<b>${escapeHtml(person.name)}</b> signed in`);
}

// ---------- matching ----------

// Single-frame best match, used by the live admin view.
function identify(face) {
  if (!face.embedding?.length || !descriptors.length) return null;
  const best = human.match.find(face.embedding, descriptors);
  if (best.index < 0 || best.similarity < threshold) return { person: null, similarity: best.similarity };
  return { person: owners[best.index], similarity: best.similarity };
}

// Each person's best similarity to this embedding, across all of their samples.
function scoreAll(embedding) {
  const best = new Map();
  for (let i = 0; i < descriptors.length; i++) {
    const s = human.match.similarity(embedding, descriptors[i]);
    if (!(best.get(owners[i]) >= s)) best.set(owners[i], s);
  }
  return best;
}

// Averages scoreAll() results over several frames, so one odd frame can't decide the answer.
function bestOverFrames(frames) {
  const totals = new Map();
  for (const frame of frames) {
    for (const [p, s] of frame) totals.set(p, (totals.get(p) || 0) + s);
  }
  let person = null;
  let similarity = 0;
  for (const [p, total] of totals) {
    const avg = total / frames.length;
    if (avg > similarity && people.includes(p)) {
      person = p;
      similarity = avg;
    }
  }
  return { person: similarity >= threshold ? person : null, similarity };
}

const goodQuality = (face, minScore = MIN_FACE_SCORE) => face.score >= minScore && Math.min(face.box[2], face.box[3]) >= MIN_FACE_PX;
const pct = (x) => `${Math.round(x * 100)}%`;

// ---------- screens ----------

let screen = 'home';
let cameraOk = false;

function showScreen(name) {
  screen = name;
  for (const el of document.querySelectorAll('.screen')) el.hidden = el.id !== name;
  $('adminToggle').textContent = name === 'admin' ? 'Close admin' : 'Admin';
  if (name === 'admin') presence.clear(); // presence isn't tracked while admin is closed
  if (name === 'register') {
    $('regName').value = '';
    $('registerLede').textContent = fullScan
      ? "Next you'll look at the camera and slowly roll your head in a circle, twice."
      : "Next, look at the camera for a second or two.";
    renderSession();
    updateRegisterHint();
    $('regName').focus();
  }
}

function renderSession() {
  const n = registeredThisSession.length;
  const shown = registeredThisSession.slice(-8).join(', ');
  $('sessionList').textContent = n ? `Registered this session (${n}): ${n > 8 ? '…, ' : ''}${shown}` : '';
}

$('homeLink').addEventListener('click', () => showScreen('home'));
$('adminToggle').addEventListener('click', () => showScreen(screen === 'admin' ? 'home' : 'admin'));
$('goScan').addEventListener('click', () => openScan('identify'));
$('goRegister').addEventListener('click', () => showScreen('register'));
$('registerBack').addEventListener('click', () => showScreen('home'));

function renderHome() {
  const n = people.length;
  $('homeCount').textContent = n ? `${plural(n, 'person', 'people')} registered on this device` : 'Nobody has registered yet. Be the first.';
}

function updateRegisterHint() {
  const name = $('regName').value.trim();
  const hint = $('registerHint');
  const taken = name && people.some((p) => p.name.toLowerCase() === name.toLowerCase());
  hint.className = taken ? 'hint warn' : 'hint';
  hint.textContent = taken ? `Someone called ${name} is already registered. If that's you, scan your face instead.` : '';
  $('registerStart').disabled = !cameraOk || !name;
}

$('regName').addEventListener('input', updateRegisterHint);
$('registerForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const name = $('regName').value.trim();
  if (name && cameraOk) openScan('register', name);
});

// ---------- detection loop ----------

// Human is not re-entrant, so all detect() calls (camera loop + photo enroll) go through one queue.
// Per-call config overrides stick to the instance, so every caller passes its own cache setting:
// the live admin view reuses results between similar frames for speed; scans and photos must not
// (a different photo, or a turned head, would otherwise get the previous embedding back).
const CACHED = { cacheSensitivity: 0.7 };
const UNCACHED = { cacheSensitivity: 0 };
let queue = Promise.resolve();
function detect(input, overrides) {
  const run = queue.then(() => human.detect(input, overrides));
  queue = run.catch(() => {});
  return run;
}

let scan = null;
const presence = new Map(); // personId -> { name, hits: number[], present, lastSeen, similarity }
let frames = 0;
let fpsAt = performance.now();

// Detection only runs while something needs it: a scan, or the live admin view.
async function loop() {
  const live = screen === 'admin' && !scan;
  if ((scan || live) && video.readyState >= 2 && !video.paused) {
    try {
      const result = await detect(video, scan ? UNCACHED : CACHED);
      if (scan) {
        onScanFaces(result.face);
      } else if (screen === 'admin') {
        const faces = result.face.map((face) => ({ face, match: identify(face) }));
        draw(faces);
        updatePresence(faces);
      }
      countFrame();
    } catch (err) {
      console.error(err);
    }
  }
  requestAnimationFrame(loop);
}

function countFrame() {
  frames++;
  const now = performance.now();
  if (now - fpsAt >= 1000) {
    $('fps').textContent = `${Math.round((frames * 1000) / (now - fpsAt))} fps`;
    frames = 0;
    fpsAt = now;
  }
}

function draw(faces) {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (overlay.width !== w || overlay.height !== h) {
    overlay.width = w;
    overlay.height = h;
  }
  ctx.clearRect(0, 0, w, h);
  const scale = Math.max(1, w / 640);
  const showLiveness = $('showLiveness').checked;

  for (const { face, match } of faces) {
    const [bx, by, bw, bh] = face.box;
    const x = w - bx - bw; // video is mirrored with CSS, so mirror boxes to match
    const known = match?.person;
    const color = known ? '#3fb950' : '#d29922';

    ctx.lineWidth = 3 * scale;
    ctx.strokeStyle = color;
    ctx.strokeRect(x, by, bw, bh);

    const lines = [known ? known.name : 'Unknown'];
    const detail = [];
    if (match) detail.push(`${pct(match.similarity)} match`);
    if (!goodQuality(face)) detail.push('low quality');
    if (showLiveness && face.real !== undefined) detail.push(`real ${pct(face.real)}`);
    if (showLiveness && face.live !== undefined) detail.push(`live ${pct(face.live)}`);
    if (detail.length) lines.push(detail.join(' · '));

    const big = 18 * scale;
    const small = 12 * scale;
    ctx.font = `600 ${big}px system-ui, sans-serif`;
    const nameW = ctx.measureText(lines[0]).width;
    ctx.font = `${small}px system-ui, sans-serif`;
    const detailW = lines[1] ? ctx.measureText(lines[1]).width : 0;
    const pad = 6 * scale;
    const labelH = big + (lines[1] ? small + 4 * scale : 0) + pad * 2;
    const labelW = Math.max(nameW, detailW) + pad * 2;
    const ly = by - labelH >= 0 ? by - labelH : by + bh;

    ctx.fillStyle = color;
    ctx.fillRect(x - ctx.lineWidth / 2, ly, labelW, labelH);
    ctx.fillStyle = '#0e1116';
    ctx.textBaseline = 'top';
    ctx.font = `600 ${big}px system-ui, sans-serif`;
    ctx.fillText(lines[0], x + pad, ly + pad);
    if (lines[1]) {
      ctx.font = `${small}px system-ui, sans-serif`;
      ctx.fillText(lines[1], x + pad, ly + pad + big + 4 * scale);
    }
  }
}

function updatePresence(faces) {
  const now = Date.now();
  let unknown = 0;
  for (const { match } of faces) {
    if (!match?.person) {
      unknown++;
      continue;
    }
    const { person, similarity } = match;
    let p = presence.get(person.id);
    if (!p) {
      p = { name: person.name, hits: [], present: false, lastSeen: 0, similarity: 0 };
      presence.set(person.id, p);
    }
    p.hits = p.hits.filter((t) => now - t < ARRIVE_WINDOW_MS);
    p.hits.push(now);
    p.lastSeen = now;
    p.similarity = similarity;
    if (!p.present && p.hits.length >= ARRIVE_HITS) {
      p.present = true;
      log(`<b>${escapeHtml(p.name)}</b> arrived`);
    }
  }
  for (const p of presence.values()) {
    if (p.present && now - p.lastSeen > LEAVE_AFTER_MS) {
      p.present = false;
      log(`<b>${escapeHtml(p.name)}</b> left`);
    }
  }
  renderHere(now, unknown);
}

// ---------- circle scan (register + sign in) ----------

// Register has two modes. Quick (the default): look at the camera while the ring fills, and a few
// straight-on samples are kept. Sign-in also asks for a straight-on face, so these are the samples
// that matter most. Full circle is the phone-style setup: rolling the head lights the ticks in the
// direction it points, and each direction adds a sample, so the live admin view also recognises
// turned heads. Two passes.
//
// Sign in reuses the same screen: the user looks straight at the camera while the ring fills, and
// the answer is the person whose samples match best on average across those frames.
//
// Head direction comes from the face mesh and is measured from a straight-on baseline (a webcam
// above the screen makes "straight" read as a few degrees of pitch). In the mirrored preview
// +yaw points screen-right and +pitch points screen-down, so atan2(pitch, yaw) is the screen angle.
const TICKS = 72;
const TOP_TICK = TICKS * 3 / 4; // tick 0 is at 3 o'clock; sign-in progress starts at 12
const SECTORS = 8;             // one sample per 45 degrees of head direction, per pass
const PASSES = 2;
const YAW_REACH = 0.22;        // radians from baseline that count as pointing in a direction
const PITCH_REACH = 0.15;      // people tilt up/down less far than they turn, so ask for less
const MAX_TURN = 0.8;          // beyond ~45 degrees the embedding gets unreliable
const TICK_SPREAD = 2;         // ticks lit either side of the current direction
const COMPLETE_FRACTION = 0.9; // the last few ticks are filled in for free
const BASELINE_FRAMES = 6;
const BASELINE_MAX = 0.35;     // absolute yaw/pitch allowed while looking "straight"
const QUICK_FRAMES = BASELINE_FRAMES + (QUICK_SAMPLES - 1) * QUICK_EVERY; // quick ring fills over these

const scanCanvas = $('scanCanvas');
const sctx = scanCanvas.getContext('2d');
let rendering = false;

function openScan(mode, name = '') {
  if (!cameraOk) return;
  clearTimeout(scan?.timer);
  // The <video> lives in the (hidden) admin view; make sure the browser hasn't paused it.
  if (video.paused) video.play().catch(() => {});
  document.activeElement?.blur(); // so Enter doesn't resubmit the form behind the overlay
  scan = {
    mode,
    name,
    phase: mode === 'register' ? 'position' : 'identify',
    // position -> [duplicate] -> capture -> done                   (register, quick)
    // position -> [duplicate] -> scan -> between -> scan -> done   (register, full circle)
    // identify -> [waiting] -> [flash] -> [challenge] -> done      (sign in)
    quick: !fullScan,
    real: [],          // per-frame values while signing in: anti-spoof, liveness,
    live: [],
    yaws: [],          // head yaw and mouth openness (for this person's baseline)
    mouths: [],
    base: null,        // { yaw, mouth } when looking straight at the camera
    match: null,       // who the face matched, kept hidden until every check passes
    challenge: null,   // { steps, flashes } from the server
    challengeError: false,
    flash: null,       // { colours, start, sums } while the screen flashes
    flashTries: 0,
    step: 0,           // index into challenge.steps
    stepAt: 0,
    ready: false,      // seen facing the camera since this step began
    lostFrames: 0,
    glyph: '?',
    captureFrames: 0,
    pass: 1,
    samples: [],
    baselineFrames: [],
    baseline: null,
    target: null,      // existing person this registration adds to, if their face already matched
    frames: [],        // per-frame scoreAll() results while signing in
    lit: new Float64Array(TICKS), // time each tick lit up, 0 = not yet
    sectors: new Set(),
    face: null,
    focus: null,
    pointer: null,
    tint: 'ok',
    doneAt: 0,
    timer: 0,
  };
  if (mode === 'identify' && needsChallenge()) {
    // Fetched now so it's ready by the time the face is identified.
    const e = scan;
    fetchChallenge(allowedMoves()).then((c) => { e.challenge = c; }, (err) => {
      e.challengeError = true;
      console.error(err);
    });
  }
  setFlashColour('');
  $('scanScreen').hidden = false;
  const size = Math.round(scanCanvas.getBoundingClientRect().width || 360) * (window.devicePixelRatio || 1);
  scanCanvas.width = size;
  scanCanvas.height = size;
  $('scanTitle').textContent = mode === 'register' ? `Registering ${name}` : 'Sign in';
  setScanText(mode === 'register' && fullScan ? 'Position your face within the circle.' : 'Look straight at the camera.');
  setActions([cancelAction()]);
  if (!rendering) {
    rendering = true;
    requestAnimationFrame(renderScan);
  }
}

function closeScan(next) {
  clearTimeout(scan?.timer);
  scan = null;
  $('scanScreen').hidden = true;
  setFlashColour('');
  if (next) showScreen(next);
}

// Paints the whole scan screen in a flash colour ('' to clear). Text gets a shadow so it stays
// readable on bright colours.
function setFlashColour(css) {
  $('scanScreen').style.background = css;
  $('scanScreen').classList.toggle('flashing', !!css);
}

function setScanText(text, sub = '', warn = false) {
  if (text !== null) $('scanText').textContent = text;
  $('scanSub').textContent = sub;
  $('scanSub').className = warn ? 'warn' : '';
}

const cancelAction = () => ({ label: 'Cancel', onClick: () => closeScan() });

function setActions(actions) {
  $('scanActions').replaceChildren(...actions.map(({ label, primary, onClick }) => {
    const b = document.createElement('button');
    b.textContent = label;
    if (primary) b.className = 'primary';
    b.addEventListener('click', onClick);
    return b;
  }));
  $('scanActions').querySelector('.primary')?.focus();
}

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && scan) closeScan();
});

function onScanFaces(faces) {
  const e = scan;
  e.face = faces.length === 1 ? faces[0] : null;
  if (e.phase === 'identify') identifyStep(e, faces);
  else if (e.phase === 'waiting') startChecks(e);
  else if (e.phase === 'flash') flashStep(e, faces);
  else if (e.phase === 'challenge') challengeStep(e, faces);
  else if (e.phase === 'position' || e.phase === 'capture' || e.phase === 'scan') registerStep(e, faces);
}

// Lights the ring clockwise from 12 o'clock, `fraction` of the way round.
function fillProgress(e, fraction) {
  const now = performance.now();
  const upTo = Math.min(TICKS, Math.round(fraction * TICKS));
  for (let i = 0; i < upTo; i++) {
    const t = (TOP_TICK + i) % TICKS;
    if (!e.lit[t]) e.lit[t] = now;
  }
}

// Returns the single usable face in view, or null after telling the user what's wrong.
function usableFace(e, faces, minScore) {
  if (faces.length !== 1) {
    e.pointer = null;
    setScanText(null, faces.length ? 'Only one face should be in view.' : 'No face found.', true);
    return null;
  }
  const face = faces[0];
  if (!face.rotation?.angle || !face.embedding?.length || !goodQuality(face, minScore)) {
    e.pointer = null;
    setScanText(null, 'Move closer.', true);
    return null;
  }
  if (!autoZoom && !inCircle(face)) {
    e.pointer = null;
    setScanText(null, 'Move your face into the circle.', true);
    return null;
  }
  return face;
}

// With the fixed view, the circle shows the centre square of the camera image. The face counts as
// in the circle when its centre is in the middle half of it.
function inCircle(face) {
  const side = Math.min(video.videoWidth, video.videoHeight);
  const cx = face.box[0] + face.box[2] / 2;
  const cy = face.box[1] + face.box[3] / 2;
  return Math.hypot(cx - video.videoWidth / 2, cy - video.videoHeight / 2) < side * 0.25;
}

const lookingStraight = ({ yaw, pitch }) => Math.abs(yaw) <= BASELINE_MAX && Math.abs(pitch) <= BASELINE_MAX;

function identifyStep(e, faces) {
  const face = usableFace(e, faces, MIN_FACE_SCORE);
  if (!face) return;
  if (!lookingStraight(face.rotation.angle)) {
    setScanText(null, 'Look straight at the camera.', true);
    return;
  }
  setScanText(null, '');
  e.frames.push(scoreAll(face.embedding));
  e.real.push(face.real ?? 0); // a missing score counts as a fail, not a pass
  e.live.push(face.live ?? 0);
  e.yaws.push(face.rotation.angle.yaw);
  const mouth = mouthOpenness(face);
  if (mouth !== null) e.mouths.push(mouth);
  fillProgress(e, e.frames.length / IDENTIFY_FRAMES);
  if (e.frames.length < IDENTIFY_FRAMES) return;

  const match = bestOverFrames(e.frames);
  if (!match.person) {
    notRecognised(e);
    return;
  }
  e.match = match;
  if (checks.antispoof) {
    const real = average(e.real);
    const live = average(e.live);
    if (real < LIVENESS_MIN || live < LIVENESS_MIN) {
      blocked(e, `looks like a photo or screen (real ${pct(real)}, live ${pct(live)})`);
      livenessFailed(e, "This doesn't look like a live face.", `Photos and screens can't sign in. Anti-spoof ${pct(real)} · liveness ${pct(live)}`);
      return;
    }
  }
  // Now the active checks. The name stays hidden until they're done.
  e.base = { yaw: median(e.yaws), mouth: median(e.mouths) };
  startChecks(e);
}

async function fetchChallenge(moves) {
  const res = await fetch(`/api/challenge?moves=${moves.join(',')}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`challenge: HTTP ${res.status}`);
  const c = await res.json();
  const ok = Array.isArray(c.steps) && c.steps.every((s) => moves.includes(s))
    && Array.isArray(c.flashes) && c.flashes.length && c.flashes.every((f) => f in FLASH_COLOURS);
  if (!ok) throw new Error('challenge: unexpected response');
  return c;
}

// Starts the active checks once the server's challenge is here. It's requested when sign-in starts,
// so it normally is. Without one, sign-in fails rather than skipping the checks.
function startChecks(e) {
  if (!needsChallenge()) {
    welcome(e, e.match.person, e.match.similarity);
    return;
  }
  if (e.challengeError) {
    livenessFailed(e, "Couldn't start the liveness check.", 'The server did not respond. Try again.');
    return;
  }
  if (!e.challenge) {
    e.phase = 'waiting';
    return;
  }
  if (checks.flash) startFlash(e);
  else startChallenge(e);
}

const blocked = (e, why) => log(`Blocked sign-in as <b>${escapeHtml(e.match.person.name)}</b>: ${why}`);

// The face being checked must stay in view, or someone could swap a photo for a real face (or the
// other way round) while it's out of shot. Losing it for more than a moment starts sign-in over.
function trackFace(e, faces) {
  const face = faces.length === 1 && faces[0].embedding?.length && faces[0].mesh?.length >= 468 && faces[0].rotation?.angle
    ? faces[0]
    : null;
  if (face) {
    e.lostFrames = 0;
    return face;
  }
  if (faces.length > 1 || ++e.lostFrames > LOST_FRAMES) {
    openScan('identify');
    setScanText(null, 'Keep just your face in view.', true);
  }
  return null;
}

const stillMatches = (e, face) => (scoreAll(face.embedding).get(e.match.person) || 0) >= threshold;

// ----- screen flash -----

// A face a little way from a bright screen is partly lit by it, so when the screen turns red the
// face gets redder, and so on. Each colour's average face colour is reduced to chromaticity
// (r, g, b as fractions of their sum, so brightness and exposure changes drop out) and compared
// with the colours shown.
const FLASH_COLOURS = { red: [1, 0, 0], green: [0, 1, 0], blue: [0, 0, 1] };
const FLASH_CSS = { red: '#ff0000', green: '#00ff00', blue: '#0000ff' };
const sampleCanvas = document.createElement('canvas');
sampleCanvas.width = 16;
sampleCanvas.height = 16;
const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

function startFlash(e) {
  e.phase = 'flash';
  e.pointer = null;
  e.flash = {
    colours: e.challenge.flashes,
    start: performance.now() + FLASH_LEAD_MS,
    sums: e.challenge.flashes.map(() => [0, 0, 0, 0]), // r, g, b, samples
  };
  setScanText('Hold still…', 'The screen will change colour for a moment.');
}

// Detection frames during the flash: same face, still looking straight at the camera.
function flashStep(e, faces) {
  const face = trackFace(e, faces);
  if (face && !lookingStraight(face.rotation.angle)) {
    startFlash(e); // measure a still face, not a moving one
    setScanText(null, 'Hold still and look at the camera.', true);
  }
}

// Every animation frame during the flash: paint the current colour, sample the face, and analyse
// once the sequence is over.
function flashFrame(e, now) {
  const f = e.flash;
  const i = Math.floor((now - f.start) / FLASH_MS);
  if (i >= f.colours.length) {
    $('scanScreen').style.background = '';
    analyseFlash(e);
    return;
  }
  $('scanScreen').style.background = i >= 0 ? FLASH_CSS[f.colours[i]] : '';
  if (i < 0 || !e.face || now - f.start - i * FLASH_MS < FLASH_SETTLE_MS) return;
  // Inner face (cheeks, nose, mouth): skin rather than hair or background.
  const [bx, by, bw, bh] = e.face.box;
  sampleCtx.drawImage(video, bx + bw * 0.25, by + bh * 0.45, bw * 0.5, bh * 0.4, 0, 0, 16, 16);
  const px = sampleCtx.getImageData(0, 0, 16, 16).data;
  const sum = f.sums[i];
  for (let p = 0; p < px.length; p += 4) {
    sum[0] += px[p];
    sum[1] += px[p + 1];
    sum[2] += px[p + 2];
  }
  sum[3]++;
}

function analyseFlash(e) {
  const f = e.flash;
  if (f.sums.some((s) => s[3] < 2)) {
    // Too few frames measured for some colour (face lost for a moment). Run it again.
    if (++e.flashTries < FLASH_TRIES) {
      startFlash(e);
      return;
    }
    blocked(e, 'screen flash could not be measured');
    livenessFailed(e, "Couldn't measure the screen flash.", 'Keep your face in the circle and try again.');
    return;
  }
  const centre = (rows) => {
    const mean = [0, 1, 2].map((k) => average(rows.map((r) => r[k])));
    return rows.flatMap((r) => r.map((v, k) => v - mean[k]));
  };
  const seen = centre(f.sums.map(([r, g, b]) => [r, g, b].map((v) => v / (r + g + b || 1))));
  const shown = centre(f.colours.map((c) => FLASH_COLOURS[c]));
  const dot = seen.reduce((s, v, k) => s + v * shown[k], 0);
  const seenSq = seen.reduce((s, v) => s + v * v, 0);
  const shownSq = shown.reduce((s, v) => s + v * v, 0);
  const corr = seenSq > 0 ? dot / Math.sqrt(seenSq * shownSq) : 0; // does the face follow the colours?
  const shift = dot / shownSq;                                      // and by how much?
  const detail = `follow ${corr.toFixed(2)} (need ${FLASH_MIN_CORR}), shift ${shift.toFixed(4)} (need ${FLASH_MIN_SHIFT})`;
  console.info(`Screen flash: ${detail}`);
  if (corr >= FLASH_MIN_CORR && shift >= FLASH_MIN_SHIFT) {
    startChallenge(e);
    return;
  }
  blocked(e, `face didn't reflect the screen flash (${detail})`);
  livenessFailed(e, "Couldn't confirm a real face in front of the screen.", `Come a little closer to the screen and try again. Flash response ${corr.toFixed(2)}`);
}

// ----- random moves -----

const MOVES = {
  left: { prompt: '← Turn your head this way', ask: 'turn left' },
  right: { prompt: 'Turn your head this way →', ask: 'turn right' },
  mouth: { prompt: 'Open your mouth', ask: 'open your mouth' },
};

// How open the mouth is: lip gap over face height (forehead to chin).
function mouthOpenness(face) {
  const m = face.mesh;
  if (!m || m.length < 468) return null;
  return Math.abs(m[13][1] - m[14][1]) / Math.max(1e-6, Math.abs(m[10][1] - m[152][1]));
}

function startChallenge(e) {
  if (!e.challenge.steps.length || !allowedMoves().length) {
    welcome(e, e.match.person, e.match.similarity); // moves are turned off
    return;
  }
  e.phase = 'challenge';
  e.step = 0;
  beginStep(e);
}

function beginStep(e) {
  e.stepAt = performance.now();
  e.ready = false;
  const move = e.challenge.steps[e.step];
  if (!move) {
    // All moves done: one last look straight at the camera, to confirm it's still the same face.
    e.pointer = null;
    setScanText('Now look back at the camera.');
    return;
  }
  // Turns point the ring at the side to turn toward. The preview is mirrored, so screen-left is the
  // person's own left.
  e.pointer = move === 'left' ? { dir: Math.PI, reach: 1 } : move === 'right' ? { dir: 0, reach: 1 } : null;
  setScanText(MOVES[move].prompt, `Move ${e.step + 1} of ${e.challenge.steps.length}`);
}

function challengeStep(e, faces) {
  const move = e.challenge.steps[e.step]; // undefined on the final look back
  const elapsed = performance.now() - e.stepAt;
  if (elapsed > STEP_TIMEOUT_MS) {
    const ask = move ? MOVES[move].ask : 'look back at the camera';
    blocked(e, `didn't ${ask} in time`);
    livenessFailed(e, 'That took too long.', `We asked you to ${ask}. Try again.`);
    return;
  }
  const face = trackFace(e, faces);
  if (!face) return;
  const dx = face.rotation.angle.yaw - e.base.yaw; // + is the person's right (see comment above TICKS)
  const mouth = mouthOpenness(face);
  const pose = {
    left: dx < -TURN_YAW,
    right: dx > TURN_YAW,
    mouth: mouth > e.base.mouth + MOUTH_OPEN,
  };
  const resting = Math.abs(dx) < TURN_NEUTRAL && mouth < e.base.mouth + MOUTH_NEUTRAL;

  if (!move) {
    // Final look back. Straight-on is where the face embedding is reliable: it must still be them.
    if (!resting || !lookingStraight(face.rotation.angle)) return;
    if (stillMatches(e, face)) {
      welcome(e, e.match.person, e.match.similarity);
    } else {
      blocked(e, 'face changed during the moves');
      openScan('identify');
    }
    return;
  }

  // Each move starts from facing the camera with the mouth closed, so a move held over from the
  // last step doesn't count (and doesn't look like a wrong move either).
  if (!e.ready) {
    e.ready = resting;
    if (!resting && elapsed > NOT_READY_HINT_MS) setScanText(null, 'Face the camera first, then move.');
    if (resting) setScanText(null, `Move ${e.step + 1} of ${e.challenge.steps.length}`);
    return;
  }

  // A move other than the one asked for fails, so a video that cycles through every move can't
  // pass by doing them all.
  const wrong = ['left', 'right', 'mouth'].find((m) => m !== move && pose[m]);
  if (wrong) {
    blocked(e, `asked to ${MOVES[move].ask}, saw ${MOVES[wrong].ask}`);
    livenessFailed(e, "That wasn't the move we asked for.", 'Follow each instruction as it appears.');
    return;
  }
  if (!pose[move]) return;
  e.step++;
  beginStep(e);
}

const average = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);

function livenessFailed(e, text, sub) {
  finish(e, 'warn');
  e.glyph = '!';
  setScanText(text, sub);
  setActions([
    { label: 'Done', onClick: () => closeScan('home') },
    { label: 'Try again', primary: true, onClick: () => openScan('identify') },
  ]);
}

function registerStep(e, faces) {
  const minScore = e.phase === 'scan' ? MIN_ANGLED_FACE_SCORE : MIN_FACE_SCORE;
  const face = usableFace(e, faces, minScore);
  if (!face) {
    restartPosition(e);
    return;
  }
  const angle = face.rotation.angle;

  if (e.phase === 'position' || e.phase === 'capture') {
    if (!lookingStraight(angle)) {
      restartPosition(e);
      setScanText(null, 'Look straight at the camera.', true);
      return;
    }
    setScanText(null, '');
  }

  if (e.phase === 'capture') {
    e.captureFrames++;
    if (e.captureFrames % QUICK_EVERY === 0) e.samples.push([...face.embedding]);
    fillProgress(e, (BASELINE_FRAMES + e.captureFrames) / QUICK_FRAMES);
    if (e.samples.length >= QUICK_SAMPLES) completeRegistration(e);
    return;
  }

  if (e.phase === 'position') {
    e.baselineFrames.push({ yaw: angle.yaw, pitch: angle.pitch, scores: scoreAll(face.embedding) });
    if (e.quick) fillProgress(e, e.baselineFrames.length / QUICK_FRAMES);
    if (e.baselineFrames.length < BASELINE_FRAMES) return;
    const avg = (key) => e.baselineFrames.reduce((sum, f) => sum + f[key], 0) / e.baselineFrames.length;
    e.baseline = { yaw: avg('yaw'), pitch: avg('pitch') };
    e.samples.push([...face.embedding]);

    // Is this face already registered? Same name: add to them. Different name: ask.
    const match = bestOverFrames(e.baselineFrames.map((f) => f.scores));
    if (match.person && match.person.name.toLowerCase() === e.name.toLowerCase()) {
      e.target = match.person;
    } else if (match.person) {
      askDuplicate(e, match);
      return;
    }
    beginCapture(e);
    return;
  }

  // scan phase
  const dx = angle.yaw - e.baseline.yaw;
  const dy = angle.pitch - e.baseline.pitch;
  const reach = Math.hypot(dx / YAW_REACH, dy / PITCH_REACH);
  const dir = Math.atan2(dy / PITCH_REACH, dx / YAW_REACH);
  e.pointer = { dir, reach };
  if (Math.hypot(dx, dy) > MAX_TURN) {
    setScanText(null, 'Not quite so far.', true);
    return;
  }
  setScanText(null, '');
  if (reach < 1) return;

  const now = performance.now();
  const turn = ((dir + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI);
  const center = Math.round(turn * TICKS);
  for (let i = -TICK_SPREAD; i <= TICK_SPREAD; i++) {
    const t = (center + i + TICKS) % TICKS;
    if (!e.lit[t]) e.lit[t] = now;
  }
  const sector = Math.round(turn * SECTORS) % SECTORS;
  if (!e.sectors.has(sector)) {
    e.sectors.add(sector);
    e.samples.push([...face.embedding]);
  }
  if (e.lit.filter(Boolean).length >= TICKS * COMPLETE_FRACTION) finishPass(e);
}

// Losing the face (or looking away) before the baseline is set starts it over. Later phases
// just pause, so a brief slip doesn't throw away progress.
function restartPosition(e) {
  if (e.phase !== 'position') return;
  e.baselineFrames = [];
  if (e.quick) e.lit.fill(0);
}

// After the straight-on baseline: quick mode keeps sampling straight-on frames, full mode asks
// for the head-roll circle.
function beginCapture(e) {
  if (!e.quick) {
    startPass(e, 'Move your head slowly to complete the circle.');
    return;
  }
  e.phase = 'capture';
  setScanText('Hold still…');
  setActions([cancelAction()]);
}

function startPass(e, text) {
  e.phase = 'scan';
  e.lit.fill(0);
  e.sectors.clear();
  setScanText(text);
  setActions([cancelAction()]);
}

function askDuplicate(e, match) {
  e.phase = 'duplicate';
  e.pointer = null;
  const { person, similarity } = match;
  setScanText(`You're already registered as ${person.name}.`, `${pct(similarity)} match`);
  setActions([
    cancelAction(),
    { label: 'Not me, keep going', onClick: () => beginCapture(e) },
    // Goes through the normal sign-in, so the liveness check still applies.
    { label: 'Sign in instead', primary: true, onClick: () => openScan('identify') },
  ]);
}

function finishPass(e) {
  const now = performance.now();
  e.lit.forEach((t, i) => { if (!t) e.lit[i] = now; });
  e.pointer = null;
  if (e.pass < PASSES) {
    e.phase = 'between';
    setScanText('First scan complete.');
    setActions([
      cancelAction(),
      { label: 'Continue', primary: true, onClick: () => { e.pass++; startPass(e, 'Move your head slowly to complete the circle a second time.'); } },
    ]);
    return;
  }
  completeRegistration(e);
}

function completeRegistration(e) {
  const person = e.target ? addToPerson(e.target, e.samples) : createPerson(e.name, e.samples);
  registeredThisSession.push(person.name);
  $('regName').value = ''; // the form behind the overlay is ready for the next name
  const headline = e.target ? `Face updated, ${person.name}.` : `${person.name} is registered!`;
  if (batch) {
    // Batch mode: brief check mark, then straight back to the name field. Enter skips the wait.
    finish(e, 'ok', NEXT_PERSON_MS, 'register');
    setScanText(headline, 'Next person…');
    setActions([
      { label: 'Stop', onClick: () => closeScan('home') },
      { label: 'Next person', primary: true, onClick: () => closeScan('register') },
    ]);
  } else {
    finish(e, 'ok');
    setScanText(headline, 'Next time, choose "Scan my face" and look at the camera.');
    setActions([
      { label: 'Register another', onClick: () => closeScan('register') },
      { label: 'Done', primary: true, onClick: () => closeScan('home') },
    ]);
  }
}

function welcome(e, person, similarity) {
  const before = person.lastVisit ? `Last seen ${ago(person.lastVisit)}` : `Registered ${ago(person.added)}`;
  recordVisit(person);
  finish(e, 'ok');
  setScanText(`Welcome back, ${person.name}!`, `${before} · visit #${person.visits} · ${pct(similarity)} match`);
  setActions([
    { label: 'Not me', onClick: () => openScan('identify') },
    { label: 'Done', primary: true, onClick: () => closeScan('home') },
  ]);
}

function notRecognised(e) {
  finish(e, 'warn');
  setScanText(
    "We don't recognise you.",
    people.length ? "Register and you'll be recognised next time." : 'Nobody has registered yet.',
  );
  setActions([
    { label: 'Try again', onClick: () => openScan('identify') },
    { label: 'Register', primary: true, onClick: () => closeScan('register') },
  ]);
}

function finish(e, tint, after = RESULT_TIMEOUT_MS, next = 'home') {
  const now = performance.now();
  e.phase = 'done';
  e.tint = tint;
  e.doneAt = now;
  e.pointer = null;
  e.lit.forEach((t, i) => { if (!t) e.lit[i] = now; });
  e.timer = setTimeout(() => { if (scan === e) closeScan(next); }, after);
}

function renderScan(now) {
  const e = scan;
  if (!e) {
    rendering = false;
    return;
  }
  const S = scanCanvas.width;
  const c = S / 2;
  const radius = S * 0.36;
  const tickIn = S * 0.405;
  const tickLen = S * 0.04;
  sctx.clearRect(0, 0, S, S);

  // Video, mirrored, inside the circle. By default it's a fixed view of the centre of the camera
  // image and the person moves into it. With auto-zoom, the crop follows the face instead, easing
  // toward it so the circle feels steady rather than jumping with every detection.
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  sctx.save();
  sctx.beginPath();
  sctx.arc(c, c, radius, 0, Math.PI * 2);
  sctx.clip();
  sctx.fillStyle = '#000';
  sctx.fillRect(0, 0, S, S);
  if (vw && vh && !autoZoom) {
    const side = Math.min(vw, vh);
    const k = (radius * 2) / side;
    sctx.translate(c, c);
    sctx.scale(-1, 1);
    sctx.drawImage(video, (-vw / 2) * k, (-vh / 2) * k, vw * k, vh * k);
  } else if (vw && vh) {
    const target = e.face
      ? { x: e.face.box[0] + e.face.box[2] / 2, y: e.face.box[1] + e.face.box[3] / 2, size: Math.max(e.face.box[2], e.face.box[3]) * 1.9 }
      : (e.focus ?? { x: vw / 2, y: vh / 2, size: Math.min(vw, vh) * 0.8 });
    e.focus = e.focus
      ? { x: e.focus.x + (target.x - e.focus.x) * 0.15, y: e.focus.y + (target.y - e.focus.y) * 0.15, size: e.focus.size + (target.size - e.focus.size) * 0.15 }
      : target;
    // Keep the crop inside the frame where possible so a face near the edge doesn't show black.
    const half = Math.min(e.focus.size, vw, vh) / 2;
    const fx = Math.min(Math.max(e.focus.x, half), vw - half);
    const fy = Math.min(Math.max(e.focus.y, half), vh - half);
    const k = (radius * 2) / e.focus.size;
    sctx.translate(c, c);
    sctx.scale(-1, 1);
    sctx.drawImage(video, -fx * k, -fy * k, vw * k, vh * k);
  }
  sctx.restore();

  if (e.phase === 'flash') flashFrame(e, now);

  const signingIn = ['identify', 'waiting', 'flash', 'challenge'].includes(e.phase);
  const rgb = signingIn ? '88, 166, 255' : e.tint === 'warn' ? '210, 153, 34' : '63, 185, 80';
  // The ring fills while the screen flashes, and drains as a countdown for each move.
  let ring = null;
  if (e.phase === 'flash') ring = Math.max(0, (now - e.flash.start) / (FLASH_MS * e.flash.colours.length));
  if (e.phase === 'challenge') ring = Math.max(0, 1 - (now - e.stepAt) / STEP_TIMEOUT_MS);

  if (e.phase === 'done') {
    // Dim the face, then a check mark (recognised / registered) or a question mark (unknown).
    const t = Math.min(1, (now - e.doneAt) / 400);
    sctx.fillStyle = `rgba(14, 17, 22, ${0.65 * t})`;
    sctx.beginPath();
    sctx.arc(c, c, radius, 0, Math.PI * 2);
    sctx.fill();
    sctx.strokeStyle = `rgba(${rgb}, ${t})`;
    sctx.fillStyle = `rgba(${rgb}, ${t})`;
    if (e.tint === 'ok') {
      sctx.lineWidth = S * 0.03;
      sctx.lineCap = 'round';
      sctx.lineJoin = 'round';
      sctx.beginPath();
      sctx.moveTo(c - radius * 0.32, c + radius * 0.02);
      sctx.lineTo(c - radius * 0.08, c + radius * 0.26);
      sctx.lineTo(c + radius * 0.36, c - radius * 0.22);
      sctx.stroke();
    } else {
      sctx.font = `700 ${radius * 0.9}px system-ui, sans-serif`;
      sctx.textAlign = 'center';
      sctx.textBaseline = 'middle';
      sctx.fillText(e.glyph, c, c + radius * 0.04);
    }
  }

  // Tick ring. Ticks grow toward e.pointer: where the head points while registering (full circle),
  // or the side to turn toward during the moves.
  sctx.lineCap = 'round';
  sctx.lineWidth = Math.max(2, S * 0.008);
  for (let i = 0; i < TICKS; i++) {
    const a = (i / TICKS) * Math.PI * 2;
    let len = tickLen;
    if (e.pointer && (e.phase === 'scan' || e.phase === 'challenge')) {
      let diff = Math.abs(a - ((e.pointer.dir + Math.PI * 2) % (Math.PI * 2)));
      diff = Math.min(diff, Math.PI * 2 - diff);
      const near = Math.max(0, 1 - diff / 0.5) * Math.min(1, e.pointer.reach);
      len = tickLen * (1 + near);
    }
    const litFor = ring !== null
      ? ((i - TOP_TICK + TICKS) % TICKS < ring * TICKS ? 1 : 0)
      : e.lit[i] ? Math.min(1, (now - e.lit[i]) / 250) : 0;
    sctx.strokeStyle = litFor ? `rgba(${rgb}, ${0.4 + 0.6 * litFor})` : 'rgba(139, 148, 158, 0.45)';
    sctx.beginPath();
    sctx.moveTo(c + Math.cos(a) * tickIn, c + Math.sin(a) * tickIn);
    sctx.lineTo(c + Math.cos(a) * (tickIn + len), c + Math.sin(a) * (tickIn + len));
    sctx.stroke();
  }

  requestAnimationFrame(renderScan);
}

// ---------- admin: photo enrollment ----------

$('enrollPhoto').addEventListener('change', async (ev) => {
  const files = [...ev.target.files];
  ev.target.value = '';
  const name = $('photoName').value.trim();
  if (!name) {
    $('photoName').focus();
    $('photoHint').textContent = 'Type a name first.';
    return;
  }
  if (!files.length) return;
  const samples = [];
  for (const file of files) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const result = await detect(img, UNCACHED);
      // Use the biggest face in each photo.
      const face = result.face
        .filter((f) => f.embedding?.length)
        .sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3])[0];
      if (face) samples.push([...face.embedding]);
      else log(`No usable face in ${escapeHtml(file.name)}`);
    } catch (err) {
      log(`Could not read ${escapeHtml(file.name)}: ${escapeHtml(err.message)}`);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  if (samples.length) {
    addSamples(name, samples);
    $('photoHint').textContent = `Added ${plural(samples.length, 'sample')} from photos for ${name}.`;
  } else {
    $('photoHint').textContent = 'No faces found in the selected photo(s).';
  }
});

// ---------- admin: people list, import/export ----------

function renderPeople() {
  const list = $('people');
  list.replaceChildren();
  $('peopleCount').textContent = people.length ? `(${people.length})` : '';
  $('removeAll').disabled = !people.length;
  if (!people.length) {
    list.innerHTML = '<li class="empty">No one registered yet</li>';
    return;
  }
  for (const p of people) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = p.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${plural(p.samples.length, 'sample')} · ${plural(p.visits || 0, 'visit')}`;
    meta.title = p.lastVisit ? `Last seen ${ago(p.lastVisit)}` : `Registered ${ago(p.added)}`;
    const del = document.createElement('button');
    del.textContent = 'Remove';
    del.addEventListener('click', () => {
      if (!confirm(`Remove ${p.name}?`)) return;
      people = people.filter((x) => x.id !== p.id);
      presence.delete(p.id);
      savePeople();
      log(`Removed <b>${escapeHtml(p.name)}</b>`);
    });
    li.append(name, meta, del);
    list.append(li);
  }
}

$('removeAll').addEventListener('click', () => {
  if (!confirm(`Remove all ${plural(people.length, 'person', 'people')}? This can't be undone.`)) return;
  people = [];
  presence.clear();
  savePeople();
  log('Removed everyone');
});

function renderHere(now, unknown) {
  const list = $('here');
  const items = [...presence.values()]
    .filter((p) => now - p.lastSeen < HERE_NOW_MS)
    .sort((a, b) => a.name.localeCompare(b.name));
  list.replaceChildren();
  for (const p of items) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="dot"></span><span class="name"></span><span class="meta"></span>';
    li.querySelector('.name').textContent = p.name;
    li.querySelector('.meta').textContent = pct(p.similarity);
    list.append(li);
  }
  if (unknown) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="dot unknown"></span><span class="name"></span>';
    li.querySelector('.name').textContent = `${plural(unknown, 'unknown face')}`;
    list.append(li);
  }
  if (!list.children.length) list.innerHTML = '<li class="empty">Nobody detected</li>';
}

$('export').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify({ version: 1, people }, null, 0)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'faceid-people.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('import').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const incoming = Array.isArray(data) ? data : data.people;
    if (!Array.isArray(incoming)) throw new Error('no people array');
    let count = 0;
    for (const p of incoming) {
      if (typeof p.name !== 'string' || !Array.isArray(p.samples)) continue;
      const samples = p.samples.filter((s) => Array.isArray(s) && s.length);
      if (samples.length) {
        addSamples(p.name, samples);
        count++;
      }
    }
    log(`Imported ${plural(count, 'person', 'people')}`);
  } catch (err) {
    log(`Import failed: ${escapeHtml(err.message)}`);
  }
});

// ---------- settings, log, helpers ----------

$('threshold').value = threshold;
$('thresholdValue').textContent = threshold.toFixed(2);
$('threshold').addEventListener('input', (ev) => {
  threshold = Number(ev.target.value);
  $('thresholdValue').textContent = threshold.toFixed(2);
  store.set('faceid.threshold', threshold);
});

$('fullScan').checked = fullScan;
$('fullScan').addEventListener('change', (ev) => {
  fullScan = ev.target.checked;
  store.set('faceid.fullScan', fullScan);
});

$('autoZoom').checked = autoZoom;
$('autoZoom').addEventListener('change', (ev) => {
  autoZoom = ev.target.checked;
  store.set('faceid.autoZoom', autoZoom);
});

// Sign-in checks: one checkbox per entry in `checks`, named check-<key>.
function syncChecks() {
  for (const key of ['turns', 'mouth']) $(`check-${key}`).disabled = !checks.moves;
  const on = [checks.antispoof && 'anti-spoof', checks.flash && 'screen flash', allowedMoves().length && 'random moves'].filter(Boolean);
  $('checksSummary').textContent = on.length
    ? `Sign-in runs: ${on.join(', ')}.`
    : 'All checks are off: anyone whose face matches signs in, including from a photo.';
  $('checksSummary').className = on.length ? 'hint' : 'hint warn';
}
for (const key of Object.keys(checks)) {
  const box = $(`check-${key}`);
  box.checked = checks[key];
  box.addEventListener('change', () => {
    checks[key] = box.checked;
    store.set('faceid.checks', checks);
    syncChecks();
  });
}
syncChecks();

$('batchMode').checked = batch;
$('batchMode').addEventListener('change', (ev) => {
  batch = ev.target.checked;
  store.set('faceid.batch', batch);
});

function log(html) {
  const li = document.createElement('li');
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  li.innerHTML = `<time>${time}</time>${html}`;
  $('log').prepend(li);
  while ($('log').children.length > 100) $('log').lastChild.remove();
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function ago(ts) {
  const s = Math.round((ts - Date.now()) / 1000);
  if (s > -45) return 'just now';
  for (const [unit, size] of [['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (-s >= size) return relative.format(Math.round(s / size), unit);
  }
  return relative.format(s, 'second');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function setStatus(text, kind = '') {
  const el = $('status');
  el.textContent = text;
  el.className = `pill ${kind}`;
}

// ---------- startup ----------

async function startCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    $('placeholder').remove();
    return true;
  } catch (err) {
    $('placeholder').textContent = `Camera unavailable: ${err.message}. You can still add people from photos.`;
    $('homeCount').textContent = `Camera unavailable: ${err.message}`;
    return false;
  }
}

async function main() {
  savePeople();
  try {
    await human.load();
    await human.warmup();
  } catch (err) {
    setStatus('Model load failed', 'err');
    log(`Model load failed: ${escapeHtml(err.message)}`);
    throw err;
  }
  log(`Models loaded (${human.tf.getBackend()} backend)`);
  cameraOk = await startCamera();
  $('goScan').disabled = !cameraOk;
  $('goRegister').disabled = !cameraOk;
  updateRegisterHint();
  setStatus(cameraOk ? 'Ready' : 'No camera', cameraOk ? 'ok' : 'err');
  requestAnimationFrame(loop);
}

main();
