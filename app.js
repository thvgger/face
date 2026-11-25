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
// Sign-in liveness, modelled on Human's faceid demo: the anti-spoof ("real") and liveness ("live")
// models must pass on average, and the person must blink when asked. A photo can't blink.
const LIVENESS_MIN = 0.5;      // minimum average real/live score over the identify frames
const BLINK_CLOSED = 0.5;      // eyes count as closed below this fraction of their open size...
const BLINK_OPEN = 0.8;        // ...and open again above this
const BLINK_TIMEOUT_MS = 6000;
const BLINK_HINT_MS = 2500;    // after this, suggest a slower blink (low frame rates can miss fast ones)
const BLINK_LOST_FRAMES = 5;   // face out of view this long during the blink: start sign-in over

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
let livenessCheck = store.get('faceid.liveness', true); // blink + anti-spoof before signing in
const registeredThisSession = [];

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
    // identify -> [blink] -> done                                  (sign in)
    quick: !fullScan,
    real: [],          // per-frame anti-spoof / liveness scores while signing in
    live: [],
    eyes: [],          // per-frame eye openness while signing in, for the blink baseline
    match: null,       // who the face matched, kept hidden until the blink passes
    blinkAt: 0,
    eyesClosed: false,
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
  if (next) showScreen(next);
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
  else if (e.phase === 'blink') blinkStep(e, faces);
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
  return face;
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
  const open = eyeOpenness(face);
  if (open !== null) e.eyes.push(open);
  fillProgress(e, e.frames.length / IDENTIFY_FRAMES);
  if (e.frames.length < IDENTIFY_FRAMES) return;

  const match = bestOverFrames(e.frames);
  if (!match.person) {
    notRecognised(e);
    return;
  }
  if (!livenessCheck) {
    welcome(e, match.person, match.similarity);
    return;
  }
  const real = average(e.real);
  const live = average(e.live);
  if (real < LIVENESS_MIN || live < LIVENESS_MIN) {
    log(`Blocked sign-in as <b>${escapeHtml(match.person.name)}</b>: looks like a photo or screen (real ${pct(real)}, live ${pct(live)})`);
    livenessFailed(e, "This doesn't look like a live face.", `Photos and screens can't sign in. Anti-spoof ${pct(real)} · liveness ${pct(live)}`);
    return;
  }
  // Passive checks passed: now the active one. The name stays hidden until it's done.
  e.phase = 'blink';
  e.match = match;
  e.openEyes = median(e.eyes);
  e.blinkAt = performance.now();
  setScanText('Now blink.');
}

const average = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);

// How open the eyes are: eyelid gap over eye-region height, averaged over both eyes. These are the
// face-mesh landmarks Human's own blink gesture uses.
function eyeOpenness(face) {
  const m = face.mesh;
  if (!m || m.length < 468) return null;
  const ratio = (a, b, c, d) => Math.abs(m[a][1] - m[b][1]) / Math.max(1e-6, Math.abs(m[c][1] - m[d][1]));
  return (ratio(374, 386, 443, 450) + ratio(145, 159, 223, 230)) / 2;
}

// A blink is the eyes closing well below their usual openness for this person, then reopening.
function blinkStep(e, faces) {
  const elapsed = performance.now() - e.blinkAt;
  if (elapsed > BLINK_TIMEOUT_MS) {
    log(`Blocked sign-in as <b>${escapeHtml(e.match.person.name)}</b>: no blink`);
    livenessFailed(e, "We didn't see you blink.", 'Look at the camera and blink when asked.');
    return;
  }
  const face = faces.length === 1 && faces[0].embedding?.length ? faces[0] : null;
  if (!face) {
    // Someone could swap a photo for a real face while it's out of view, so don't carry on.
    if (faces.length > 1 || ++e.lostFrames > BLINK_LOST_FRAMES) {
      openScan('identify');
      setScanText(null, 'Keep just your face in view.', true);
    }
    return;
  }
  e.lostFrames = 0;
  setScanText(null, elapsed > BLINK_HINT_MS ? 'Try a slow, full blink.' : '');
  const open = eyeOpenness(face);
  if (open === null || !e.openEyes) return;
  if (!e.eyesClosed) {
    if (open < e.openEyes * BLINK_CLOSED) e.eyesClosed = true;
    return;
  }
  if (open < e.openEyes * BLINK_OPEN) return;
  // Eyes are open again. Check the face that blinked is the one that matched.
  const { person, similarity } = e.match;
  if ((scoreAll(face.embedding).get(person) || 0) >= threshold) {
    welcome(e, person, similarity);
  } else {
    openScan('identify');
  }
}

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

  // Video, cropped around the face and mirrored, inside the circle. The crop eases toward the
  // face so the circle feels steady rather than jumping with every detection.
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  sctx.save();
  sctx.beginPath();
  sctx.arc(c, c, radius, 0, Math.PI * 2);
  sctx.clip();
  sctx.fillStyle = '#000';
  sctx.fillRect(0, 0, S, S);
  if (vw && vh) {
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

  const signingIn = e.phase === 'identify' || e.phase === 'blink';
  const rgb = signingIn ? '88, 166, 255' : e.tint === 'warn' ? '210, 153, 34' : '63, 185, 80';
  // While waiting for a blink, the ring drains as a countdown.
  const blinkLeft = e.phase === 'blink' ? Math.max(0, 1 - (now - e.blinkAt) / BLINK_TIMEOUT_MS) : 0;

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

  // Tick ring. While registering, unlit ticks grow toward the direction the head is pointing.
  sctx.lineCap = 'round';
  sctx.lineWidth = Math.max(2, S * 0.008);
  for (let i = 0; i < TICKS; i++) {
    const a = (i / TICKS) * Math.PI * 2;
    let len = tickLen;
    if (e.pointer && e.phase === 'scan') {
      let diff = Math.abs(a - ((e.pointer.dir + Math.PI * 2) % (Math.PI * 2)));
      diff = Math.min(diff, Math.PI * 2 - diff);
      const near = Math.max(0, 1 - diff / 0.5) * Math.min(1, e.pointer.reach);
      len = tickLen * (1 + near);
    }
    const litFor = e.phase === 'blink'
      ? ((i - TOP_TICK + TICKS) % TICKS < blinkLeft * TICKS ? 1 : 0)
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

$('liveness').checked = livenessCheck;
$('liveness').addEventListener('change', (ev) => {
  livenessCheck = ev.target.checked;
  store.set('faceid.liveness', livenessCheck);
});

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
