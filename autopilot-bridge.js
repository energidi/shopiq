// ShopIQ Autopilot endpoints for shopiq-bridge.js. All paths start with /autopilot/.
//
// Read (GET):    /autopilot/data, /autopilot/trace?run_id=<id>[&mock=1], /autopilot/drill?event_id=<id>
// Write (POST):  /autopilot/pause {"on":true|false}, /autopilot/mock {"night":1-5}, /autopilot/real-run,
//                /autopilot/reset, /autopilot/restore {"name":"<snapshot>"}
//
// Safety:
// - The Host header must be 127.0.0.1:<port> or localhost:<port> (blocks DNS rebinding).
// - Reads: same origin (no Origin header) or an origin in ORIGINS.
// - Writes: only from the page this helper serves (http://127.0.0.1:<port> or http://localhost:<port>), with the x-shopiq header.
// - Every write is logged to output/logs/autopilot_actions.jsonl. Every request is logged (no body) to output/logs/bridge_<date>.log.
// - A real run starts the scheduled task "ShopIQ wake", so it runs exactly like the 07:00 run.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { status } = require('./autopilot-status.js');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function clock() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', month: '2-digit', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { stamp: `${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}`, day: `${p.year}${p.month}${p.day}`, text: `${MONTHS[Number(p.month) - 1]} ${p.day}, ${p.year} ${p.hour}:${p.minute}:${p.second}` };
}

module.exports = function autopilotBridge({ root, port, origins, runTask, taskInfo }) {
  const R = (...p) => path.join(root, ...p);
  const LOCAL = ['http://127.0.0.1:' + port, 'http://localhost:' + port];
  const HOSTS = ['127.0.0.1:' + port, 'localhost:' + port];
  const st = status(root);
  let mockChild = null;
  let tasks = { at: 0, list: [{ name: 'tasks', checking: true }] };

  // Scheduled task info. Data requests use the cache and never wait for PowerShell (it can take 6 seconds).
  // A stale cache (over 60 seconds) is read again in the background. Only the safety check before a write reads it at once.
  const PS_TASKS = "Get-ScheduledTask -TaskName 'ShopIQ feed','ShopIQ wake' -ErrorAction SilentlyContinue | ForEach-Object { $i = $_ | Get-ScheduledTaskInfo; [pscustomobject]@{ name = $_.TaskName; state = [string]$_.State; last_result = $i.LastTaskResult; last_run = $i.LastRunTime.ToString('MMMM dd, yyyy HH:mm'); next_run = $i.NextRunTime.ToString('MMMM dd, yyyy HH:mm') } } | ConvertTo-Json -Compress";
  const parseTasks = (out) => { try { const v = JSON.parse(out); return Array.isArray(v) ? v : [v]; } catch { return [{ name: 'tasks', error: 'could not read the scheduled tasks' }]; } };
  const readTasksNow = taskInfo || (() => parseTasks(spawnSync('powershell.exe', ['-NoProfile', '-Command', PS_TASKS], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).stdout));
  const readTasksLater = taskInfo ? () => Promise.resolve(taskInfo()) : () => new Promise((resolve) => {
    let out = '';
    const p = spawn('powershell.exe', ['-NoProfile', '-Command', PS_TASKS], { windowsHide: true });
    const timer = setTimeout(() => p.kill(), 15000);
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => { clearTimeout(timer); resolve(parseTasks('')); });
    p.on('close', () => { clearTimeout(timer); resolve(parseTasks(out)); });
  });
  let refreshing = null;
  function refreshTasks() {
    if (!refreshing) refreshing = readTasksLater().then((list) => { tasks = { at: Date.now(), list }; }).finally(() => { refreshing = null; });
    return refreshing;
  }
  function getTasks() {
    if (Date.now() - tasks.at > 60000) refreshTasks();
    return tasks.list;
  }
  refreshTasks(); // Fill the cache when the helper starts.
  const startTask = runTask || ((name) => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', `Start-ScheduledTask -TaskName '${name}'`], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    return r.status === 0 ? { ok: true } : { ok: false, error: (r.stderr || 'Start-ScheduledTask failed').slice(0, 300) };
  });

  function logRequest(req, res) {
    const t0 = Date.now();
    res.on('finish', () => {
      try {
        const c = clock();
        fs.mkdirSync(R('output', 'logs'), { recursive: true });
        fs.appendFileSync(R('output', 'logs', `bridge_${c.day}.log`), `${c.text} ${req.method} ${req.url.split('?')[0]} origin=${req.headers.origin || '-'} status=${res.statusCode} ms=${Date.now() - t0}\n`);
      } catch { /* logging must never break a request */ }
    });
  }
  function action(name, origin, result, detail = {}) {
    fs.mkdirSync(R('output', 'logs'), { recursive: true });
    fs.appendFileSync(R('output', 'logs', 'autopilot_actions.jsonl'), JSON.stringify({ ts: clock().text, action: name, origin: origin || '-', result, detail }) + '\n');
  }
  function send(res, code, obj, origin) {
    const h = { 'content-type': 'application/json', 'cache-control': 'no-store', vary: 'Origin' };
    if (origin) { h['access-control-allow-origin'] = origin; h['access-control-allow-headers'] = 'content-type, x-shopiq'; h['access-control-allow-methods'] = 'GET, POST, OPTIONS'; h['access-control-allow-private-network'] = 'true'; }
    res.writeHead(code, h);
    res.end(JSON.stringify(obj));
  }
  function body(req, cb) {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 2000) req.destroy(); });
    req.on('end', () => { let v = {}; try { v = b ? JSON.parse(b) : {}; } catch { v = null; } cb(v); });
  }

  // Snapshot of state/ with a manifest (Autopilot T6).
  function snapshot(reason) {
    const c = clock();
    const dir = R('snapshots', c.stamp);
    if (fs.existsSync(dir)) throw new Error('A snapshot from this second exists. Try again in one second.');
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    const files = fs.existsSync(R('state')) ? fs.readdirSync(R('state')).filter((f) => fs.statSync(R('state', f)).isFile()) : [];
    for (const f of files) fs.copyFileSync(R('state', f), path.join(dir, 'state', f));
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ created: c.text, reason, files }, null, 2) + '\n');
    return { name: c.stamp, files };
  }
  function clearState() {
    for (const f of fs.readdirSync(R('state'))) if (fs.statSync(R('state', f)).isFile()) fs.unlinkSync(R('state', f));
  }
  function wakeRunning() {
    tasks = { at: Date.now(), list: readTasksNow() };
    return tasks.list.some((t) => t.state === 'Running');
  }

  function handle(req, res) {
    const origin = req.headers.origin;
    const url = new URL(req.url, 'http://x');
    if (!HOSTS.includes(req.headers.host)) return send(res, 403, { error: 'Host not allowed.' });
    if (origin && !origins.includes(origin)) return send(res, 403, { error: 'Origin not allowed.' });
    if (req.method === 'OPTIONS') return send(res, 204, {}, origin);
    try {
      if (req.method === 'GET') {
        if (url.pathname === '/autopilot/data' && url.searchParams.get('refresh') === '1') return refreshTasks().then(() => send(res, 200, st.data(tasks.list), origin), (e) => send(res, 500, { error: String(e.message || e) }, origin));
        if (url.pathname === '/autopilot/data') return send(res, 200, st.data(getTasks()), origin);
        if (url.pathname === '/autopilot/trace') return send(res, 200, { run_id: url.searchParams.get('run_id'), lines: st.trace(String(url.searchParams.get('run_id')), url.searchParams.get('mock') === '1') }, origin);
        if (url.pathname === '/autopilot/drill') return send(res, 200, st.drill(String(url.searchParams.get('event_id'))), origin);
        return send(res, 404, { error: 'Not found.' }, origin);
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'Use GET or POST.' }, origin);
      // Writes: only the page this helper serves, with the x-shopiq header.
      if (!LOCAL.includes(origin) || !req.headers['x-shopiq']) {
        action(url.pathname.replace('/autopilot/', ''), origin, 'refused', { reason: 'write from an origin other than the local helper page' });
        return send(res, 403, { error: 'Changes are allowed only from the page at http://127.0.0.1:' + port + '/.' }, origin);
      }
      return body(req, (b) => {
        if (b === null) return send(res, 400, { error: 'Bad JSON.' }, origin);
        try {
          if (url.pathname === '/autopilot/pause') {
            const on = b.on === true;
            fs.mkdirSync(R('control'), { recursive: true });
            if (on) fs.writeFileSync(R('control', 'PAUSE'), ''); else if (fs.existsSync(R('control', 'PAUSE'))) fs.unlinkSync(R('control', 'PAUSE'));
            action(on ? 'kill_switch_on' : 'kill_switch_off', origin, 'done');
            return send(res, 200, { paused: on }, origin);
          }
          if (url.pathname === '/autopilot/real-run') {
            if (wakeRunning()) { action('real_run', origin, 'refused', { reason: 'a scheduled task is running' }); return send(res, 409, { error: 'A scheduled task is running now.' }, origin); }
            const r = startTask('ShopIQ wake');
            action('real_run', origin, r.ok ? 'started' : 'failed', r.ok ? { task: 'ShopIQ wake' } : { error: r.error });
            return send(res, r.ok ? 200 : 500, r.ok ? { started: true } : { error: r.error }, origin);
          }
          if (url.pathname === '/autopilot/reset') {
            if (wakeRunning()) { action('reset', origin, 'refused', { reason: 'a scheduled task is running' }); return send(res, 409, { error: 'A scheduled task is running now.' }, origin); }
            const s = snapshot('reset demo state');
            clearState();
            action('reset', origin, 'done', { snapshot: s.name, files: s.files });
            return send(res, 200, { snapshot: s.name }, origin);
          }
          if (url.pathname === '/autopilot/restore') {
            const name = String(b.name || '');
            if (!/^\d{8}-\d{6}$/.test(name) || !fs.existsSync(R('snapshots', name, 'state'))) return send(res, 400, { error: 'No such snapshot.' }, origin);
            if (wakeRunning()) { action('restore', origin, 'refused', { reason: 'a scheduled task is running' }); return send(res, 409, { error: 'A scheduled task is running now.' }, origin); }
            const s = snapshot(`before restore of ${name}`);
            clearState();
            const files = fs.readdirSync(R('snapshots', name, 'state'));
            for (const f of files) fs.copyFileSync(R('snapshots', name, 'state', f), R('state', f));
            action('restore', origin, 'done', { restored: name, snapshot_before: s.name, files });
            return send(res, 200, { restored: name, snapshot_before: s.name }, origin);
          }
          if (url.pathname === '/autopilot/mock') {
            const night = Number(b.night);
            if (![1, 2, 3, 4, 5].includes(night)) return send(res, 400, { error: 'Night must be 1 to 5.' }, origin);
            if (mockChild) return send(res, 409, { error: 'A Mock run is already playing.' }, origin);
            res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache', 'access-control-allow-origin': origin, vary: 'Origin' });
            mockChild = spawn(process.execPath, [path.join(__dirname, 'autopilot-mock.js'), String(night)], { cwd: __dirname, windowsHide: true, env: { ...process.env, MOCK_DIR: R('mock_runs'), AUTOPILOT_ROOT: root } });
            let runId = '';
            mockChild.stdout.on('data', (d) => { const t = String(d); const m = t.match(/"run_id":"(run-\d{8}-\d{6})"/); if (m && !runId) runId = m[1]; res.write(t); });
            mockChild.on('close', (code) => { mockChild = null; action('mock_run', origin, code === 0 ? 'done' : 'failed', { night, run_id: runId }); res.end(); });
            res.on('close', () => { if (mockChild) mockChild.kill(); });
            return undefined;
          }
          return send(res, 404, { error: 'Not found.' }, origin);
        } catch (err) { return send(res, 500, { error: err.message }, origin); }
      });
    } catch (err) { return send(res, 400, { error: err.message }, origin); }
  }

  return { handle, logRequest };
};
