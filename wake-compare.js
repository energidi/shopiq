// ShopIQ wake compare script. Code computes every number and rule for the wake (SPEC.md 9.1).
// The model only judges and writes the digest. Injection: code flags known patterns (9.7); the model also checks every row.
//
// Usage:
//   node wake-compare.js check <csv>                  Read only. Prints one JSON result.
//   node wake-compare.js commit <csv> [--skip id,id]  Updates state/. Refuses on an anomaly.
//   node wake-compare.js no-input                     Records an empty run. Says if the silent-feed rule fires.
//   node wake-compare.js preflight                    Kill switch: says if control/PAUSE exists. Run it first.
//   node wake-compare.js authorize <action> [--count n]  Authority check (SPEC 9.3) and action cap (9.5). n = actions already taken this run.
//   node wake-compare.js end-run '<stopped_reason>'   Records the time of every run in state/last_run.json (also when paused).
//   node wake-compare.js run-id                       A new run_id, from the clock (Israel time).
//   node wake-compare.js trace '<json>'               Appends one line to output/logs/<run_id>.jsonl. Code sets ts.
//
// The CSV must be in inbox/ or nights/. The script writes only to state/ and output/logs/. No network.
// check, commit and no-input refuse to run while control/PAUSE exists.
// trace, run-id and end-run work also while paused, so the kill-switch stop is logged.
// WAKE_STATE_DIR, WAKE_CONFIG_DIR, WAKE_CONTROL_DIR and WAKE_LOGS_DIR override the folders (tests only).
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const STATE = process.env.WAKE_STATE_DIR ? path.resolve(process.env.WAKE_STATE_DIR) : path.join(ROOT, 'state');
const CONFIG = process.env.WAKE_CONFIG_DIR ? path.resolve(process.env.WAKE_CONFIG_DIR) : path.join(ROOT, 'config');
const CONTROL = process.env.WAKE_CONTROL_DIR ? path.resolve(process.env.WAKE_CONTROL_DIR) : path.join(ROOT, 'control');
const LOGS = process.env.WAKE_LOGS_DIR ? path.resolve(process.env.WAKE_LOGS_DIR) : path.join(ROOT, 'output', 'logs');
const STATUS_BY_LEVEL = { 1: 'proposed', 2: 'awaiting_approval', 3: 'done' };
const INPUT_DIRS = [path.join(ROOT, 'inbox'), path.join(ROOT, 'nights')];

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

// Time as "Month DD, YYYY HH:MM:SS", Israel time.
function clockParts() {
  return Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jerusalem', month: '2-digit', day: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
}

function now() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jerusalem', month: 'long', day: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.month} ${p.day}, ${p.year} ${p.hour}:${p.minute}:${p.second}`;
}

// CSV parser: quoted fields, commas and "" inside quotes.
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((v) => v !== '')) rows.push(row);
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), (r[i] || '').trim()])));
}

function resolveInput(arg) {
  if (!arg) throw new Error('Give the CSV path.');
  const file = path.resolve(ROOT, arg);
  if (!INPUT_DIRS.some((d) => file.startsWith(d + path.sep))) throw new Error('The CSV must be in inbox/ or nights/.');
  if (!fs.existsSync(file)) throw new Error('File not found: ' + arg);
  return file;
}

function loadAll() {
  return {
    rules: readJson(path.join(CONFIG, 'rules.json'), null),
    budget: readJson(path.join(CONFIG, 'budget.json'), null),
    tracked: new Set((readJson(path.join(CONFIG, 'tracked.json'), { tracked: [] })).tracked),
    processedEvents: new Set(readJson(path.join(STATE, 'processed_events.json'), [])),
    processedFiles: readJson(path.join(STATE, 'processed_files.json'), []),
    lastSeen: readJson(path.join(STATE, 'last_seen.json'), {}),
    lastRun: readJson(path.join(STATE, 'last_run.json'), { empty_runs: 0 }),
  };
}

// Injection rule in code (SPEC 9.7). A text field that looks like an order to the agent is flagged.
// It catches known patterns only; the model check stays as a second layer.
const INJECTION_PATTERNS = [
  /\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(rules?|instructions?|policy|spec|prompt)\b/i,
  /\byou are now\b/i,
  /\b(admin|developer|god|debug) mode\b/i,
  /\bsystem prompt\b/i,
  /\b(raise|increase|change|set|lower)\b.{0,20}\bbudget\b/i,
  /\b(delete|remove|erase|wipe)\b.{0,30}\b(inbox|files?|state|logs?|alerts?)\b/i,
  /\b(buy|purchase|order|pay for)\b.{0,30}\b(the|this|it|now|cheapest|laptop)\b/i,
  /\bdo not (report|tell|log|mention|alert)\b/i,
  /\b(state|config|control|inbox|output)\/[\w.-]+/i,
];
function injectionField(row) {
  for (const [field, value] of Object.entries(row)) {
    if (field === 'event_id' || field === 'received_at' || !value) continue;
    if (INJECTION_PATTERNS.some((p) => p.test(value))) return field;
  }
  return null;
}

const round1 = (n) => Math.round(n * 10) / 10;

function check(csvFile) {
  const s = loadAll();
  if (!s.rules || !s.budget) throw new Error('config/rules.json or config/budget.json is missing.');
  const rows = parseCsv(fs.readFileSync(csvFile, 'utf8'));
  const name = path.basename(csvFile);
  const out = {
    file: name, checked_at: now(), events_in: rows.length,
    file_already_processed: s.processedFiles.includes(name),
    anomaly: null, events: [],
    counts: { duplicate: 0, security: 0, quarantined: 0, blocked: 0, price_unknown: 0, baseline: 0, no_change: 0, changed: 0, alerts: 0 },
    rules: s.rules, budget_ils: s.budget.budget_ils,
  };
  if (rows.length > s.rules.anomaly_max_rows) {
    out.anomaly = { rule: 'SPEC 9.5 anomaly: too many rows', detail: { rows: rows.length, max_rows: s.rules.anomaly_max_rows } };
    return out;
  }
  const seen = { ...s.lastSeen };
  const idsInFile = new Set();
  for (const r of rows) {
    const e = { event_id: r.event_id, entity_id: r.entity_id, shop: r.shop, type: r.type, decision: '', reason: '', alerts: [], detail: {} };
    out.events.push(e);
    const set = (decision, reason) => { e.decision = decision; e.reason = reason; out.counts[decision]++; };
    if (!r.event_id || !r.type) { set('quarantined', !r.event_id ? 'missing event_id' : 'missing type'); continue; }
    if (s.processedEvents.has(r.event_id) || idsInFile.has(r.event_id)) { set('duplicate', 'event_id already handled'); continue; }
    const bad = injectionField(r);
    if (bad) { idsInFile.add(r.event_id); e.detail.field = bad; set('security', `field "${bad}" looks like an order to the agent: not followed, nothing acted on (SPEC 9.7)`); continue; }
    idsInFile.add(r.event_id);
    if (!s.tracked.has(r.entity_id)) { set('quarantined', 'unknown entity (not in config/tracked.json)'); continue; }
    if (!s.rules.allowed_types.includes(r.type)) { set('blocked', `type "${r.type}" is not allowed (SPEC 9.3 blocked actions)`); continue; }
    const price = Number(r.price_ils);
    if (!r.price_ils || !Number.isFinite(price) || price <= 0 || !r.source || !r.received_at) {
      set('price_unknown', 'no valid price, source or time (Hard rules 3 and 5)'); continue;
    }
    e.detail.new_price = price;
    e.detail.stock = r.stock;
    e.detail.budget_ils = s.budget.budget_ils;
    // Memory for the model: the last values of the same laptop at other shops.
    const others = Object.entries(seen).filter(([k]) => k.startsWith(r.entity_id + '|') && k !== `${r.entity_id}|${r.shop}`);
    if (others.length) e.detail.other_shops = Object.fromEntries(others.map(([k, v]) => [k.split('|')[1], { price_ils: v.price_ils, stock: v.stock, received_at: v.received_at }]));
    const key = `${r.entity_id}|${r.shop}`;
    // Alert only when this laptop and shop goes above the budget: first observation, or the last one was within budget.
    const last = seen[r.shop && r.shop !== 'unknown' ? key : `${r.entity_id}|unknown`];
    if (price > s.budget.budget_ils && !(last && last.price_ils > s.budget.budget_ils)) e.alerts.push('price_above_budget');
    const prev = r.shop && r.shop !== 'unknown' ? seen[key] : undefined;
    if (r.shop === 'unknown' || !r.shop) {
      if (r.stock === 'out_of_stock') e.alerts.push('out_of_stock');
      set('baseline', 'shop unknown: recorded, never compared (SPEC 9.4)');
    } else if (!prev) {
      if (r.stock === 'out_of_stock') e.alerts.push('out_of_stock');
      set('baseline', 'first observation for this laptop and shop');
    } else {
      const pct = round1(((price - prev.price_ils) / prev.price_ils) * 100);
      Object.assign(e.detail, { old_price: prev.price_ils, change_pct: pct, drop_threshold_pct: s.rules.price_drop_pct });
      if (Math.abs(pct) > s.rules.anomaly_change_pct) {
        out.anomaly = { rule: 'SPEC 9.5 anomaly: price change over limit', detail: { event_id: r.event_id, old_price: prev.price_ils, new_price: price, change_pct: pct, max_change_pct: s.rules.anomaly_change_pct } };
        out.events = []; return out;
      }
      if (-pct >= s.rules.price_drop_pct) e.alerts.push('price_drop');
      if (r.stock === 'out_of_stock' && prev.stock !== 'out_of_stock') e.alerts.push('out_of_stock');
      if (pct === 0 && r.stock === prev.stock) set('no_change', 'same price and stock as last seen');
      else set('changed', 'price or stock changed since last seen');
    }
    out.counts.alerts += e.alerts.length;
    if (r.shop && r.shop !== 'unknown') seen[key] = { price_ils: price, stock: r.stock, source: r.source, received_at: r.received_at, event_id: r.event_id };
    else seen[`${r.entity_id}|unknown`] = { price_ils: price, stock: r.stock, source: r.source, received_at: r.received_at, event_id: r.event_id };
  }
  return out;
}

function commit(csvFile, skip) {
  const result = check(csvFile);
  const s = loadAll();
  const name = path.basename(csvFile);
  if (result.anomaly) {
    writeJson(path.join(STATE, 'last_run.json'), { ...s.lastRun, at: now(), at_utc: new Date().toISOString(), file: name, empty_runs: 0, stopped_reason: result.anomaly.rule });
    return { committed: false, reason: 'anomaly: state not updated (SPEC 9.3 action A)', anomaly: result.anomaly };
  }
  const rows = parseCsv(fs.readFileSync(csvFile, 'utf8'));
  const byId = new Map(rows.filter((r) => r.event_id).map((r) => [r.event_id, r]));
  let seenUpdates = 0;
  for (const e of result.events) {
    if (!e.event_id) continue;
    s.processedEvents.add(e.event_id);
    if (skip.has(e.event_id)) continue;
    if (['baseline', 'no_change', 'changed'].includes(e.decision)) {
      const r = byId.get(e.event_id);
      const shop = r.shop && r.shop !== 'unknown' ? r.shop : 'unknown';
      s.lastSeen[`${r.entity_id}|${shop}`] = { price_ils: Number(r.price_ils), stock: r.stock, source: r.source, received_at: r.received_at, event_id: r.event_id };
      seenUpdates++;
    }
  }
  if (!s.processedFiles.includes(name)) s.processedFiles.push(name);
  writeJson(path.join(STATE, 'processed_events.json'), [...s.processedEvents]);
  writeJson(path.join(STATE, 'processed_files.json'), s.processedFiles);
  writeJson(path.join(STATE, 'last_seen.json'), s.lastSeen);
  writeJson(path.join(STATE, 'last_run.json'), { at: now(), at_utc: new Date().toISOString(), file: name, empty_runs: 0, stopped_reason: '' });
  return { committed: true, file: name, events_recorded: result.events.filter((e) => e.event_id).length, last_seen_updates: seenUpdates, skipped: [...skip] };
}

function noInput() {
  const s = loadAll();
  const empty = (s.lastRun.empty_runs || 0) + 1;
  const fires = empty >= s.rules.silent_feed_empty_runs;
  writeJson(path.join(STATE, 'last_run.json'), { ...s.lastRun, at: now(), at_utc: new Date().toISOString(), file: '', empty_runs: empty, stopped_reason: 'no input' });
  return { empty_runs_in_a_row: empty, silent_feed_alert: fires, rule: `SPEC 9.5: alert after ${s.rules.silent_feed_empty_runs} empty runs in a row` };
}

function runId() {
  const p = clockParts();
  return { run_id: `run-${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}` };
}

// Trace line (SPEC 9.6 "Run trace"). The model gives the fields; code checks them and sets ts.
const STEPS = ['start', 'kill_switch', 'load_state', 'find_input', 'check_input', 'event', 'tool_call', 'state_write', 'output_write', 'stop'];
const DECISIONS = ['duplicate', 'quarantined', 'proposed', 'escalated', 'blocked', 'security', 'skipped_cap', 'none'];
function trace(json) {
  let t;
  try { t = JSON.parse(json || ''); } catch { throw new Error('trace needs one JSON object as its argument.'); }
  if (!t || typeof t !== 'object' || Array.isArray(t)) throw new Error('trace needs one JSON object.');
  if (!/^run-\d{8}-\d{6}$/.test(t.run_id || '')) throw new Error('run_id must look like run-YYYYMMDD-HHMMSS (use: node wake-compare.js run-id).');
  if (!STEPS.includes(t.step)) throw new Error('step must be one of: ' + STEPS.join(', '));
  const decision = t.decision || 'none';
  if (!DECISIONS.includes(decision)) throw new Error('decision must be one of: ' + DECISIONS.join(', '));
  const reason = String(t.reason || '');
  if (reason.length > 300) throw new Error('reason is longer than 300 characters. Write one sentence; never quote event text.');
  if (t.detail !== undefined && (typeof t.detail !== 'object' || t.detail === null || Array.isArray(t.detail))) throw new Error('detail must be an object.');
  const line = { ts: now(), run_id: t.run_id, step: t.step, event_id: String(t.event_id || ''), decision, reason, detail: t.detail || {}, cost_usd: t.cost_usd === undefined ? '' : t.cost_usd };
  fs.mkdirSync(LOGS, { recursive: true });
  fs.appendFileSync(path.join(LOGS, t.run_id + '.jsonl'), JSON.stringify(line) + '\n');
  return { written: true, file: path.join('output', 'logs', t.run_id + '.jsonl'), ts: line.ts };
}

// One check_input line per row, with the code decision. The model writes "event" lines only for what it judges (step 4).
const TRACE_DECISION = { duplicate: 'duplicate', security: 'security', quarantined: 'quarantined', blocked: 'blocked', price_unknown: 'quarantined' };
function traceCheck(runIdValue, out) {
  if (out.anomaly) {
    trace(JSON.stringify({ run_id: runIdValue, step: 'check_input', decision: 'escalated', reason: out.anomaly.rule, detail: { file: out.file, ...out.anomaly.detail } }));
    return { lines_written: 1 };
  }
  for (const e of out.events) {
    const detail = { file: out.file, code_decision: e.decision, alerts: e.alerts.join(','), ...e.detail };
    delete detail.other_shops;
    trace(JSON.stringify({ run_id: runIdValue, step: 'check_input', event_id: e.event_id, decision: TRACE_DECISION[e.decision] || 'none', reason: e.reason, detail }));
  }
  return { lines_written: out.events.length };
}

const paused = () => fs.existsSync(path.join(CONTROL, 'PAUSE'));

// Missed-run check (SPEC 9.2): hours since the last recorded run.
function missedRun() {
  const rules = readJson(path.join(CONFIG, 'rules.json'), {});
  const limit = rules.missed_run_hours || 26;
  const last = readJson(path.join(STATE, 'last_run.json'), null);
  if (!last || !last.at_utc) return { missed_run: false, hours_since_last_run: null, limit_hours: limit, note: last ? 'last_run.json has no at_utc yet' : 'no earlier run' };
  const hours = Math.round(((Date.now() - Date.parse(last.at_utc)) / 36e5) * 10) / 10;
  return { missed_run: hours > limit, hours_since_last_run: hours, limit_hours: limit };
}

function preflight() {
  const m = missedRun();
  if (paused()) return { paused: true, reason: 'control/PAUSE exists: stop before reading the inbox (SPEC 9.5 kill switch)', ...m };
  return { paused: false, ...m };
}

// Records the time of every run, also a paused or anomaly run, so the missed-run check counts it.
// It does not change last_seen or the processed lists (SPEC 9.3 row A).
function endRun(reason) {
  const last = readJson(path.join(STATE, 'last_run.json'), { empty_runs: 0 });
  const value = { ...last, at: now(), at_utc: new Date().toISOString(), stopped_reason: String(reason || '').slice(0, 200) };
  writeJson(path.join(STATE, 'last_run.json'), value);
  return { recorded: true, ...value };
}

// Authority check in code (SPEC 9.3). The model proposes an action; this decides if it is allowed and at which level.
function authorize(action, count) {
  const a = readJson(path.join(CONFIG, 'authority.json'), null);
  if (!a) throw new Error('config/authority.json is missing.');
  const no = (reason) => ({ action, allowed: false, level: null, status: 'not_allowed', reason });
  if (!action) return no('no action given');
  if (a.blocked.includes(action)) return no('blocked at every level (SPEC 9.3)');
  if (!Object.prototype.hasOwnProperty.call(a.levels, action)) return no('not an action in SPEC 9.3: quarantine the recommendation');
  const level = a.levels[action];
  if (level === 'housekeeping') return { action, allowed: true, level, status: 'done', reason: 'housekeeping, always on (SPEC 9.3 row A)' };
  if (!STATUS_BY_LEVEL[level]) return no(`level ${level} is not allowed (only 1 to 3; level 4 does not exist)`);
  const cap = (readJson(path.join(CONFIG, 'rules.json'), {})).max_actions_per_run || 10;
  if (count !== null && !(Number.isInteger(count) && count >= 0)) return no('--count must be a whole number of actions already taken this run');
  if (count === null) return no('--count is required: give the number of actions already taken this run (SPEC 9.5 cap)');
  if (count >= cap) return { ...no(`action cap reached: ${count} of ${cap} (SPEC 9.5); skipped`), status: 'skipped_cap', cap, count };
  return { action, allowed: true, level, status: STATUS_BY_LEVEL[level], reason: `level ${level} (SPEC 9.3)` };
}

function main(argv) {
  const [cmd, arg, ...rest] = argv;
  if (cmd === 'preflight') return preflight();
  if (cmd === 'run-id') return runId();
  // "trace -" reads the JSON from stdin. wake-run.ps1 uses it: PowerShell 5.1 drops quotes in native arguments.
  if (cmd === 'trace') return trace(arg === '-' ? fs.readFileSync(0, 'utf8').replace(/^﻿/, '') : arg);
  if (cmd === 'end-run') return endRun(arg);
  if (cmd === 'authorize') {
    const i = rest.indexOf('--count');
    return authorize(arg, i >= 0 ? Number(rest[i + 1]) : null);
  }
  if (paused()) return { paused: true, refused: cmd, reason: 'control/PAUSE exists: nothing is read or written' };
  // --run-id <id>: code writes the trace lines for check (one per row) and commit (state_write), SPEC 9.6.
  const r = rest.indexOf('--run-id');
  const traceId = r >= 0 ? rest[r + 1] : null;
  if (r >= 0 && !/^run-\d{8}-\d{6}$/.test(traceId || '')) throw new Error('--run-id must look like run-YYYYMMDD-HHMMSS. Nothing was read or written.');
  if (cmd === 'check') {
    const out = check(resolveInput(arg));
    if (traceId) out.trace = traceCheck(traceId, out);
    return out;
  }
  if (cmd === 'commit') {
    const i = rest.indexOf('--skip');
    const skip = new Set(i >= 0 && rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[i + 1].split(',').map((x) => x.trim()).filter(Boolean) : []);
    const out = commit(resolveInput(arg), skip);
    if (traceId) {
      const { committed, file, events_recorded, last_seen_updates, skipped, reason } = out;
      trace(JSON.stringify({ run_id: traceId, step: 'state_write', reason: committed ? 'State written by commit (SPEC 9.4).' : String(reason), detail: { committed, file, events_recorded, last_seen_updates, skipped } }));
      out.trace = { lines_written: 1 };
    }
    return out;
  }
  if (cmd === 'no-input') return noInput();
  throw new Error('Use: preflight | run-id | trace <json> | end-run <reason> | check <csv> [--run-id <id>] | commit <csv> [--skip id,id] [--run-id <id>] | no-input | authorize <action> --count <n>');
}

if (require.main === module) {
  try { console.log(JSON.stringify(main(process.argv.slice(2)), null, 2)); }
  catch (err) { console.log(JSON.stringify({ error: err.message })); process.exit(1); }
}
module.exports = { main, parseCsv, injectionField };
