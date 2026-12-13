// ShopIQ bridge. Runs Claude Code for the selector page (CLI mode).
// Start: node shopiq-bridge.js   Stop: Ctrl+C
// Listens on 127.0.0.1 only. Accepts requests from the allowed page origins only (see ORIGINS).
// CLI mode needs this file to sit in the Lesson 8 folder, next to the .claude folder.
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.SHOPIQ_PORT) || 8787;
const CWD = __dirname;
const TOOLS = ['Agent', 'WebSearch', 'WebFetch', 'Read'];
const MAX_MISSION = 600;
// Page origins allowed to call this helper: a page opened from disk, and the live page.
const ORIGINS = ['null', 'https://energidi.github.io', 'http://127.0.0.1:' + PORT, 'http://localhost:' + PORT];
const fs = require('fs');
const PAGE = path.join(__dirname, 'shopiq-selector.html');
// Speed limits passed to the orchestrator. They override the slower suggested limits in the skills.
const SPEED = 'Speed mode, finish in about one minute: tell every agent to make at most 2 web searches and at most 1 page read, and the research agent to return at most 3 candidates. Call price and review agents in parallel. Keep all text short. After the report, end with ONE fenced json block and nothing after it: {"status":"complete|partial|nothing-qualifies","ranked":[{"name":"","price_ils":0,"label":"live|estimate","confidence":"high|medium|low","evidence":"one short line","source":"https url"}],"rejected":["name: reason"]}';
let child = null;
const autopilot = require('./autopilot-bridge.js')({ root: __dirname, port: PORT, origins: ORIGINS });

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
  autopilot.logRequest(req, res);
  // Autopilot tab (read the wake's files, kill switch, Mock, real run). The search below does not change.
  if (req.url.startsWith('/autopilot/')) return autopilot.handle(req, res);
  // Serve the page from this helper: open http://127.0.0.1:8787/ . Same origin, no browser permission needed.
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    fs.readFile(PAGE, (e, buf) => {
      if (e) { res.writeHead(404); return res.end('shopiq-selector.html not found next to shopiq-bridge.js'); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(buf);
    });
    return;
  }
  if (req.method === 'GET' && req.url === '/ping') {
    if (origin && ORIGINS.indexOf(origin) < 0) return send(res, 403, { error: 'Origin not allowed.' }, 'null');
    return send(res, 200, { ok: true }, origin);
  }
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
    const args = ['-p', '/shopiq-orchestrate ' + mission + ' ' + SPEED, '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--allowedTools', TOOLS.join(',')];
    // The reply is a stream of JSON lines: {"p":"progress text"} ... then {"done":true,"text":"..."} or {"error":"..."}.
    res.writeHead(200, {
      'content-type': 'application/x-ndjson',
      'cache-control': 'no-cache',
      'access-control-allow-origin': origin,
      'access-control-allow-private-network': 'true',
      'vary': 'Origin'
    });
    const put = (o) => { if (!res.writableEnded) res.write(JSON.stringify(o) + '\n'); };
    let buf = '', err = '', finalText = null;
    const agentById = {};
    const short = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    function onLine(line) {
      let ev; try { ev = JSON.parse(line); } catch (e) { return; }
      if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
        ev.message.content.forEach((c) => {
          const who = ev.parent_tool_use_id ? 'subagent' : 'orchestrator';
          if (c.type === 'tool_use') {
            const i = c.input || {};
            if (c.name === 'Agent' && c.id) agentById[c.id] = i.subagent_type || '';
            const ag = ev.parent_tool_use_id ? (agentById[ev.parent_tool_use_id] || '') : (i.subagent_type || '');
            put({ p: who + ' uses ' + c.name + ': ' + short(i.query || i.url || i.description || i.subagent_type || i.file_path || ''), tool: c.name, agent: ag, q: short(i.query || ''), url: String(i.url || '').slice(0, 300) });
          } else if (c.type === 'text' && c.text && c.text.trim()) put({ p: who + ': ' + short(c.text) });
        });
      } else if (ev.type === 'user' && !ev.parent_tool_use_id && ev.message && Array.isArray(ev.message.content)) {
        ev.message.content.forEach((c) => { if (c.type === 'tool_result' && agentById[c.tool_use_id]) put({ agentDone: agentById[c.tool_use_id] }); });
      } else if (ev.type === 'result') finalText = ev.result || '';
    }
    child = spawn('claude', args, { cwd: CWD, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { child = null; put({ error: 'Cannot start claude: ' + e.message }); res.end(); });
    child.on('close', (code, sig) => {
      child = null;
      if (buf.trim()) onLine(buf);
      if (res.writableEnded) return;
      if (sig) put({ cancelled: true });
      else if (code !== 0 && finalText === null) put({ error: 'claude exited with code ' + code + '. ' + err.slice(0, 500) });
      else put({ done: true, text: finalText || '' });
      res.end();
    });
    res.on('close', () => { if (child) child.kill(); });
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('ShopIQ bridge ready on http://127.0.0.1:' + PORT);
  console.log('Working folder: ' + path.resolve(CWD));
  console.log('Open this address in your browser for CLI mode: http://127.0.0.1:' + PORT + '/');
  console.log('Press Ctrl+C to stop.');
});
