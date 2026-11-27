// Tiny static file server, plus the sign-in liveness challenge. The camera API needs a secure
// context, and http://localhost counts as one, so this is all the prototype needs.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// ---------- liveness challenge ----------

// Each sign-in gets a fresh random sequence of moves and screen-flash colours, so a pre-recorded
// video can't know what to do. NOTE: the browser still checks whether the person did it; for
// that to be tamper-proof, the frames have to be checked here too (see README).
const CHALLENGE_MOVES = 3;
const CHALLENGE_FLASHES = 5;
const MOVES = ['left', 'right', 'mouth'];
const COLOURS = ['red', 'green', 'blue'];

// Random picks with no item repeating the one before it. crypto.randomInt is unpredictable.
function sequence(items, n) {
  const out = [];
  while (out.length < n) {
    const next = items[crypto.randomInt(items.length)];
    if (next !== out[out.length - 1]) out.push(next);
  }
  return out;
}

// `allowed` is the moves turned on in Admin (?moves=left,right,mouth); unknown names are ignored.
// With only one kind of move there's nothing to randomise, so it's asked for once.
function challenge(allowed) {
  const moves = MOVES.filter((m) => allowed.includes(m));
  let flashes;
  do flashes = sequence(COLOURS, CHALLENGE_FLASHES);
  while (new Set(flashes).size < COLOURS.length); // use every colour at least once
  const steps = moves.length > 1 ? sequence(moves, CHALLENGE_MOVES) : moves;
  return { steps, flashes };
}

const root = __dirname;
const port = Number(process.env.PORT) || 8080;

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

http.createServer((req, res) => {
  let url;
  let pathname;
  try {
    url = new URL(req.url, 'http://localhost');
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (pathname === '/api/challenge') {
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' }).end();
      return;
    }
    const allowed = (url.searchParams.get('moves') ?? MOVES.join(',')).split(',');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(challenge(allowed)));
    return;
  }
  if (pathname === '/') pathname = '/index.html';
  const file = path.join(root, pathname);
  if (!file.startsWith(root + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': mime[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
    });
    fs.createReadStream(file).pipe(res);
  });
}).listen(port, '127.0.0.1', () => {
  console.log(`Face ID prototype running at http://localhost:${port}`);
});
