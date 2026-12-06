// ShopIQ bridge. Runs Claude Code for the selector page (CLI mode).
// Start: node shopiq-bridge.js   Stop: Ctrl+C
// Listens on 127.0.0.1 only. Accepts requests from the allowed page origins only (see ORIGINS).
// CLI mode needs this file to sit in the Lesson 8 folder, next to the .claude folder.
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 8787;
const CWD = __dirname;
const TOOLS = ['Agent', 'WebSearch', 'WebFetch', 'Read'];
const MAX_MISSION = 600;
// Page origins allowed to call this helper: a page opened from disk, and the live page.
const ORIGINS = ['null', 'https://energidi.github.io'];
let child = null;

function send(res, code, obj, origin) {
  res.writeHead(code, {
    'content-type': 'application/json',
    'access-control-allow-origin': origin || 'null',
    'access-control-allow-headers': 'content-type, x-shopiq',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-private-network': 'true',
    'vary': 'Origin'
  });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  if (ORIGINS.indexOf(origin) < 0) return send(res, 403, { error: 'Origin not allowed.' }, 'null');
  if (req.method === 'OPTIONS') return send(res, 204, {}, origin);
  if (req.method !== 'POST' || !req.headers['x-shopiq']) return send(res, 400, { error: 'Bad request.' }, origin);

  if (req.url === '/cancel') {
    if (child) child.kill();
    return send(res, 200, { ok: true }, origin);
  }
  if (req.url !== '/run') return send(res, 404, { error: 'Not found.' }, origin);
  if (child) return send(res, 409, { error: 'A run is already in progress.' }, origin);

  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 4000) req.destroy(); });
  req.on('end', () => {
    let mission;
    try { mission = String(JSON.parse(body).mission || '').trim(); } catch (e) { return send(res, 400, { error: 'Bad JSON.' }, origin); }
    if (!mission || mission.length > MAX_MISSION) return send(res, 400, { error: 'Mission is empty or too long.' }, origin);

    // No shell. The mission is one argument.
    const args = ['-p', '/shopiq-orchestrate ' + mission, '--allowedTools', TOOLS.join(',')];
    let out = '', err = '';
    child = spawn('claude', args, { cwd: CWD, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { child = null; send(res, 500, { error: 'Cannot start claude: ' + e.message }, origin); });
    child.on('close', (code, sig) => {
      child = null;
      if (res.writableEnded) return;
      if (sig) return send(res, 200, { cancelled: true }, origin);
      if (code !== 0) return send(res, 500, { error: 'claude exited with code ' + code + '. ' + err.slice(0, 500) }, origin);
      send(res, 200, { text: out }, origin);
    });
    res.on('close', () => { if (child && !res.writableEnded) child.kill(); });
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('ShopIQ bridge ready on http://127.0.0.1:' + PORT);
  console.log('Working folder: ' + path.resolve(CWD));
  console.log('Press Ctrl+C to stop.');
});
