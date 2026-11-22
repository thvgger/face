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
      log(`Could not save: ${err.message}`);
    }
  },
};

/** @type {{ id: string, name: string, samples: number[][], added: number }[]} */
let people = store.get('faceid.people', []);
// Human normalises similarity so ~0.5+ is a match. On Human's sample photos, different people
// peaked at 0.43; the same person across years scored 0.32-0.42, so enroll from the camera.
let threshold = store.get('faceid.threshold', 0.5);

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
}

function addSamples(name, samples) {
  const existing = people.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    existing.samples.push(...samples);
  } else {
    people.push({ id: crypto.randomUUID(), name, samples, added: Date.now() });
  }
  savePeople();
  log(`Enrolled <b>${escapeHtml(name)}</b> (+${samples.length} sample${samples.length === 1 ? '' : 's'})`);
}

// ---------- matching ----------

function identify(face) {
  if (!face.embedding?.length || !descriptors.length) return null;
  const best = human.match.find(face.embedding, descriptors);
  if (best.index < 0 || best.similarity < threshold) return { person: null, similarity: best.similarity };
  return { person: owners[best.index], similarity: best.similarity };
}

const goodQuality = (face, minScore = MIN_FACE_SCORE) => face.score >= minScore && Math.min(face.box[2], face.box[3]) >= MIN_FACE_PX;

// ---------- detection loop ----------

// Human is not re-entrant, so all detect() calls (camera loop + photo enroll) go through one queue.
// Per-call config overrides stick to the instance, so every caller passes its own cache setting:
// live scanning reuses results between similar frames for speed; photos and enrollment must not
// (a different photo, or a turned head, would otherwise get the previous embedding back).
const CACHED = { cacheSensitivity: 0.7 };
const UNCACHED = { cacheSensitivity: 0 };
let queue = Promise.resolve();
function detect(input, overrides) {
  const run = queue.then(() => human.detect(input, overrides));
  queue = run.catch(() => {});
  return run;
}

let enrollment = null;
const presence = new Map(); // personId -> { name, hits: number[], present, lastSeen, similarity }
let frames = 0;
let fpsAt = performance.now();

async function loop() {
  if (video.readyState >= 2 && !video.paused) {
    try {
      const result = await detect(video, enrollment ? UNCACHED : CACHED);
      const faces = result.face.map((face) => ({ face, match: identify(face) }));
      draw(faces);
      updatePresence(faces);
      if (enrollment) onEnrollFaces(result.face);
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
    if (match) detail.push(`${Math.round(match.similarity * 100)}% match`);
    if (!goodQuality(face)) detail.push('low quality');
    if (showLiveness && face.real !== undefined) detail.push(`real ${Math.round(face.real * 100)}%`);
    if (showLiveness && face.live !== undefined) detail.push(`live ${Math.round(face.live * 100)}%`);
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

// ---------- enrollment (circle scan) ----------

// Phone-style setup: the face sits in a circle ringed by ticks, and rolling the head lights the
// ticks in the direction it points. Each direction also contributes an embedding sample, so the
// person is later recognised from more than just straight on. Two passes, like the real thing.
//
// Head direction comes from the face mesh and is measured from a straight-on baseline (a webcam
// above the screen makes "straight" read as a few degrees of pitch). In the mirrored preview
// +yaw points screen-right and +pitch points screen-down, so atan2(pitch, yaw) is the screen angle.
const TICKS = 72;
const SECTORS = 8;             // one sample per 45 degrees of head direction, per pass
const PASSES = 2;
const YAW_REACH = 0.22;        // radians from baseline that count as pointing in a direction
const PITCH_REACH = 0.15;      // people tilt up/down less far than they turn, so ask for less
const MAX_TURN = 0.8;          // beyond ~45 degrees the embedding gets unreliable
const TICK_SPREAD = 2;         // ticks lit either side of the current direction
const COMPLETE_FRACTION = 0.9; // the last few ticks are filled in for free
const BASELINE_FRAMES = 6;
const BASELINE_MAX = 0.35;     // absolute yaw/pitch allowed while setting the baseline

const enrollCanvas = $('enrollCanvas');
const ectx = enrollCanvas.getContext('2d');

function startEnrollment(name) {
  enrollment = {
    name,
    pass: 1,
    phase: 'position', // position -> scan -> between -> scan -> done
    samples: [],
    baselineFrames: [],
    baseline: null,
    lit: new Float64Array(TICKS), // time each tick lit up, 0 = not yet
    sectors: new Set(),
    face: null,
    focus: null,
    pointer: null,
    doneAt: 0,
  };
  const size = Math.round(enrollCanvas.getBoundingClientRect().width || 360) * (window.devicePixelRatio || 1);
  enrollCanvas.width = size;
  enrollCanvas.height = size;
  $('enrollTitle').textContent = name;
  $('enrollNext').hidden = true;
  $('enrollCancel').hidden = false;
  setEnrollText('Position your face within the circle.', '');
  $('enrollScreen').hidden = false;
  requestAnimationFrame(renderEnroll);
}

function closeEnrollment() {
  enrollment = null;
  $('enrollScreen').hidden = true;
}

function setEnrollText(text, sub) {
  if (text !== null) $('enrollText').textContent = text;
  $('enrollSub').textContent = sub;
}

function onEnrollFaces(faces) {
  const e = enrollment;  e.face = faces.length === 1 ? faces[0] : null;
  if (e.phase !== 'position' && e.phase !== 'scan') return;

  if (faces.length !== 1) {
    e.pointer = null;
    e.baselineFrames = [];
    setEnrollText(null, faces.length ? 'Only one face should be in view.' : 'No face found.');
    return;
  }
  const face = faces[0];
  const angle = face.rotation?.angle;
  const minScore = e.phase === 'scan' ? MIN_ANGLED_FACE_SCORE : MIN_FACE_SCORE;
  if (!angle || !face.embedding?.length || !goodQuality(face, minScore)) {
    e.pointer = null;
    setEnrollText(null, 'Move closer.');
    return;
  }

  if (e.phase === 'position') {
    if (Math.abs(angle.yaw) > BASELINE_MAX || Math.abs(angle.pitch) > BASELINE_MAX) {
      e.baselineFrames = [];
      setEnrollText(null, 'Look straight at the camera.');
      return;
    }
    setEnrollText(null, '');
    e.baselineFrames.push({ yaw: angle.yaw, pitch: angle.pitch });
    if (e.baselineFrames.length < BASELINE_FRAMES) return;
    const avg = (key) => e.baselineFrames.reduce((sum, f) => sum + f[key], 0) / e.baselineFrames.length;
    e.baseline = { yaw: avg('yaw'), pitch: avg('pitch') };
    e.samples.push([...face.embedding]);
    e.phase = 'scan';
    setEnrollText('Move your head slowly to complete the circle.', '');
    return;
  }

  // scan phase
  const dx = angle.yaw - e.baseline.yaw;
  const dy = angle.pitch - e.baseline.pitch;
  const reach = Math.hypot(dx / YAW_REACH, dy / PITCH_REACH);
  const dir = Math.atan2(dy / PITCH_REACH, dx / YAW_REACH);
  e.pointer = { dir, reach };
  if (Math.hypot(dx, dy) > MAX_TURN) {
    setEnrollText(null, 'Not quite so far.');
    return;
  }
  setEnrollText(null, '');
  if (reach < 1) return;

  const now = performance.now();
  const center = Math.round(((dir + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI) * TICKS);
  for (let i = -TICK_SPREAD; i <= TICK_SPREAD; i++) {
    const t = (center + i + TICKS) % TICKS;
    if (!e.lit[t]) e.lit[t] = now;
  }
  const sector = Math.round(((dir + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI) * SECTORS) % SECTORS;
  if (!e.sectors.has(sector)) {
    e.sectors.add(sector);
    e.samples.push([...face.embedding]);
  }
  if (e.lit.filter(Boolean).length >= TICKS * COMPLETE_FRACTION) finishPass();
}

function finishPass() {
  const e = enrollment;
  const now = performance.now();
  e.lit.forEach((t, i) => { if (!t) e.lit[i] = now; });
  e.pointer = null;
  if (e.pass < PASSES) {
    e.phase = 'between';
    setEnrollText('First scan complete.', '');
    $('enrollNext').textContent = 'Continue';
    $('enrollNext').hidden = false;
    return;
  }
  e.phase = 'done';
  e.doneAt = now;
  addSamples(e.name, e.samples);
  setEnrollText('Face enrolled.', `${e.name} can now be recognised.`);
  $('enrollCancel').hidden = true;
  $('enrollNext').textContent = 'Done';
  $('enrollNext').hidden = false;
}

$('enrollNext').addEventListener('click', () => {
  const e = enrollment;
  if (!e || e.phase === 'done') {
    closeEnrollment();
    return;
  }
  e.pass++;
  e.phase = 'scan';
  e.lit.fill(0);
  e.sectors.clear();
  $('enrollNext').hidden = true;
  setEnrollText('Move your head slowly to complete the circle a second time.', '');
});

$('enrollCancel').addEventListener('click', closeEnrollment);
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && enrollment) closeEnrollment();
});

function renderEnroll(now) {
  const e = enrollment;
  if (!e) return;
  const S = enrollCanvas.width;
  const c = S / 2;
  const radius = S * 0.36;
  const tickIn = S * 0.405;
  const tickLen = S * 0.04;
  ectx.clearRect(0, 0, S, S);

  // Video, cropped around the face and mirrored, inside the circle. The crop eases toward the
  // face so the circle feels steady rather than jumping with every detection.
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  ectx.save();
  ectx.beginPath();
  ectx.arc(c, c, radius, 0, Math.PI * 2);
  ectx.clip();
  ectx.fillStyle = '#000';
  ectx.fillRect(0, 0, S, S);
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
    ectx.translate(c, c);
    ectx.scale(-1, 1);
    ectx.drawImage(video, -fx * k, -fy * k, vw * k, vh * k);
  }
  ectx.restore();

  if (e.phase === 'done') {
    // Dim the face and draw a check mark once it's finished.
    const t = Math.min(1, (now - e.doneAt) / 400);
    ectx.fillStyle = `rgba(14, 17, 22, ${0.6 * t})`;
    ectx.beginPath();
    ectx.arc(c, c, radius, 0, Math.PI * 2);
    ectx.fill();
    ectx.strokeStyle = `rgba(63, 185, 80, ${t})`;
    ectx.lineWidth = S * 0.03;
    ectx.lineCap = 'round';
    ectx.lineJoin = 'round';
    ectx.beginPath();
    ectx.moveTo(c - radius * 0.32, c + radius * 0.02);
    ectx.lineTo(c - radius * 0.08, c + radius * 0.26);
    ectx.lineTo(c + radius * 0.36, c - radius * 0.22);
    ectx.stroke();
  }

  // Tick ring. Unlit ticks grow toward the direction the head is pointing; lit ticks turn green.
  ectx.lineCap = 'round';
  ectx.lineWidth = Math.max(2, S * 0.008);
  for (let i = 0; i < TICKS; i++) {
    const a = (i / TICKS) * Math.PI * 2;
    let len = tickLen;
    if (e.pointer && e.phase === 'scan') {
      let diff = Math.abs(a - ((e.pointer.dir + Math.PI * 2) % (Math.PI * 2)));
      diff = Math.min(diff, Math.PI * 2 - diff);
      const near = Math.max(0, 1 - diff / 0.5) * Math.min(1, e.pointer.reach);
      len = tickLen * (1 + near);
    }
    const litFor = e.lit[i] ? Math.min(1, (now - e.lit[i]) / 250) : 0;
    ectx.strokeStyle = litFor ? `rgba(63, 185, 80, ${0.4 + 0.6 * litFor})` : 'rgba(139, 148, 158, 0.45)';
    ectx.beginPath();
    ectx.moveTo(c + Math.cos(a) * tickIn, c + Math.sin(a) * tickIn);
    ectx.lineTo(c + Math.cos(a) * (tickIn + len), c + Math.sin(a) * (tickIn + len));
    ectx.stroke();
  }

  requestAnimationFrame(renderEnroll);
}

function setEnrollHint(text) {
  $('enrollHint').textContent = text;
}

function enrollName() {
  const name = $('name').value.trim();
  if (!name) {
    $('name').focus();
    setEnrollHint('Type a name first.');
  }
  return name;
}

$('enrollCam').addEventListener('click', () => {
  const name = enrollName();
  if (name) startEnrollment(name);
});

$('enrollPhoto').addEventListener('change', async (ev) => {
  const files = [...ev.target.files];
  ev.target.value = '';
  const name = enrollName();
  if (!name || !files.length) return;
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
    setEnrollHint(`Added ${samples.length} sample(s) from photo for ${name}.`);
  } else {
    setEnrollHint('No faces found in the selected photo(s).');
  }
});

// ---------- people list, import/export ----------

function renderPeople() {
  const list = $('people');
  list.replaceChildren();
  $('peopleCount').textContent = people.length ? `(${people.length})` : '';
  if (!people.length) {
    list.innerHTML = '<li class="empty">No one enrolled yet</li>';
    return;
  }
  for (const p of people) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = p.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${p.samples.length} samples`;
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
    li.querySelector('.meta').textContent = `${Math.round(p.similarity * 100)}%`;
    list.append(li);
  }
  if (unknown) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="dot unknown"></span><span class="name"></span>';
    li.querySelector('.name').textContent = `${unknown} unknown face${unknown === 1 ? '' : 's'}`;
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
    log(`Imported ${count} ${count === 1 ? 'person' : 'people'}`);
  } catch (err) {
    log(`Import failed: ${escapeHtml(err.message)}`);
  }
});

// ---------- settings, log ----------

$('threshold').value = threshold;
$('thresholdValue').textContent = threshold.toFixed(2);
$('threshold').addEventListener('input', (ev) => {
  threshold = Number(ev.target.value);
  $('thresholdValue').textContent = threshold.toFixed(2);
  store.set('faceid.threshold', threshold);
});

function log(html) {
  const li = document.createElement('li');
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  li.innerHTML = `<time>${time}</time>${html}`;
  $('log').prepend(li);
  while ($('log').children.length > 100) $('log').lastChild.remove();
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
    $('placeholder').textContent = `Camera unavailable: ${err.message}. You can still enroll from photos.`;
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
  const cameraOk = await startCamera();
  $('enrollCam').disabled = !cameraOk;
  setStatus(cameraOk ? 'Scanning' : 'No camera', cameraOk ? 'ok' : 'err');
  requestAnimationFrame(loop);
}

main();
