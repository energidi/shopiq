// ShopIQ Autopilot Mock: plays one test night on the real rule script (wake-compare.js), for $0.
// It works in a temporary copy of the memory: mock_runs/<run_id>/state. It never writes to state/, output/ or inbox/.
// There is no model. Code stands in for the steps a model judges in a real run, and says so on each line.
//
// Usage:
//   node autopilot-mock.js <night 1-5>   Prints one JSON line per step, then a "done" line.
//
// Night N first loads nights 1 to N-1 into the temporary memory (night 4 is never loaded: it is an anomaly).
// Night 5 has no file. It also loads one earlier empty run, so this run is the second empty run in a row.
// If control/PAUSE exists, the Mock copies it and stops at the kill switch, like a real run.
// MOCK_DIR overrides the mock_runs folder. AUTOPILOT_ROOT overrides the folder whose control/PAUSE counts (tests only).
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const WC = path.join(ROOT, 'wake-compare.js');
const MOCK_DIR = process.env.MOCK_DIR ? path.resolve(process.env.MOCK_DIR) : path.join(ROOT, 'mock_runs');
const NIGHT_FILE = (n) => path.join('nights', `night_${n}.csv`);

function expectedText(night) {
  const text = fs.readFileSync(path.join(ROOT, 'nights', 'NIGHTS.md'), 'utf8');
  const m = text.match(new RegExp(`^## Night ${night}:[\\s\\S]*?(?=^## )`, 'm'));
  return m ? m[0].trim() : '';
}

function codeVersion() {
  try { return execFileSync('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return 'unknown'; }
}

function mock(night, emit) {
  if (![1, 2, 3, 4, 5].includes(night)) throw new Error('Night must be 1 to 5.');
  const base = { ...process.env };
  const tmpEnv = (dir) => ({ ...base, WAKE_STATE_DIR: path.join(dir, 'state'), WAKE_LOGS_DIR: path.join(dir, 'logs'), WAKE_CONTROL_DIR: path.join(dir, 'control') });
  // The run id comes from the same code as a real run.
  const runId = JSON.parse(execFileSync(process.execPath, [WC, 'run-id'], { encoding: 'utf8' })).run_id;
  const dir = path.join(MOCK_DIR, runId);
  if (fs.existsSync(dir)) throw new Error(`Mock run ${runId} already exists. Wait one second and try again.`);
  for (const d of ['state', 'logs', 'control']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const env = tmpEnv(dir);
  const wc = (...args) => {
    try { return JSON.parse(execFileSync(process.execPath, [WC, ...args], { env, encoding: 'utf8' })); }
    catch (err) { return JSON.parse(err.stdout || '{"error":"wake-compare failed"}'); }
  };
  const steps = [];
  let n = 0;
  const say = (o) => { const line = { i: ++n, run_id: runId, cost_usd: 0, ...o }; steps.push(line); emit(line); };
  const trace = (step, reason, detail = {}, decision = 'none', eventId = '') =>
    wc('trace', JSON.stringify({ run_id: runId, step, event_id: eventId, decision, reason, detail }));

  say({ step: 'expected', text: `What NIGHTS.md expects for night ${night}.`, detail: { expected: expectedText(night) } });

  // Preparation: the memory as it would be before this night.
  const loaded = [];
  for (let k = 1; k < Math.min(night, 4); k++) {
    const c = wc('check', NIGHT_FILE(k));
    const skip = c.events.filter((e) => e.decision === 'security').map((e) => e.event_id);
    wc('commit', NIGHT_FILE(k), '--skip', skip.join(','));
    loaded.push(`night_${k}.csv`);
  }
  if (night === 5) wc('no-input');
  say({ step: 'prep', text: `Temporary memory loaded: ${loaded.length ? loaded.join(', ') : 'empty (first night)'}${night === 5 ? ', plus one earlier empty run' : ''}. The real state/ is not used.`, detail: { loaded, earlier_empty_runs: night === 5 ? 1 : 0, folder: path.relative(ROOT, dir) } });

  // The real kill switch applies to the Mock too.
  if (fs.existsSync(path.join(process.env.AUTOPILOT_ROOT || ROOT, 'control', 'PAUSE'))) fs.writeFileSync(path.join(dir, 'control', 'PAUSE'), '');

  const summary = { night, run_id: runId, file: '', events_in: 0, duplicates: 0, quarantined: 0, proposed: 0, escalated: 0, stopped_reason: '' };
  const finish = (reason, text) => {
    summary.stopped_reason = reason;
    wc('end-run', reason);
    trace('stop', text, { stopped_reason: reason });
    say({ step: 'stop', text, detail: { stopped_reason: reason } });
    const result = { done: true, summary, alerts: steps.filter((s) => s.alert).map((s) => s.alert) };
    fs.writeFileSync(path.join(dir, 'steps.jsonl'), steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
    emit(result);
    return result;
  };

  trace('start', 'Mock run started by the Autopilot tab. No model, $0.', { by: 'mock', night, code_version: codeVersion() });
  say({ step: 'start', text: 'Mock run started. Same rule script as a real run, no model, $0.', detail: { night } });

  const pre = wc('preflight');
  trace('kill_switch', 'Preflight by code.', { paused: pre.paused, missed_run: pre.missed_run });
  say({ step: 'kill_switch', text: pre.paused ? 'control/PAUSE exists: stop before the inbox.' : 'Kill switch off.', detail: { paused: pre.paused } });
  if (pre.paused) {
    say({ step: 'alert', text: 'Alert: paused by kill switch.', alert: { event_id: '(none)', alert: 'paused by kill switch', reason: 'control/PAUSE exists. Run stopped before reading the inbox (SPEC 9.5).' } });
    return finish('paused by kill switch', 'Kill switch: stopped before the inbox.');
  }

  const state = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'state', f), 'utf8')); } catch { return d; } };
  const lastRun = state('last_run.json', { empty_runs: 0 });
  const counts = { processed_files: state('processed_files.json', []).length, processed_events: state('processed_events.json', []).length, last_seen_keys: Object.keys(state('last_seen.json', {})).length, empty_runs: lastRun.empty_runs || 0 };
  trace('load_state', 'Temporary state counted by code.', counts);
  say({ step: 'load_state', text: 'Memory loaded.', detail: counts });

  if (night === 5) {
    trace('find_input', 'No new CSV (night 5 has no file).', { new_files: 0 });
    say({ step: 'find_input', text: 'No new CSV in the inbox.', detail: { new_files: 0 } });
    const ni = wc('no-input');
    trace('check_input', 'Silent-feed rule by code.', ni);
    say({ step: 'check_input', text: `Empty runs in a row: ${ni.empty_runs_in_a_row}. Silent-feed alert: ${ni.silent_feed_alert ? 'yes' : 'no'}.`, detail: ni });
    if (ni.silent_feed_alert) {
      const a = wc('authorize', 'alert', '--count', '0');
      summary.proposed = 1;
      trace('event', 'Mock: code stands in for the model. SILENT FEED alert.', { proposal_id: `${runId}-P1`, status: a.status }, 'proposed');
      say({ step: 'event', text: `SILENT FEED alert, ${a.status} (level ${a.level}).`, model: true, alert: { event_id: '(none)', alert: 'SILENT FEED (proposed)', reason: `No new CSV for ${ni.empty_runs_in_a_row} empty runs in a row (SPEC 9.5).` }, detail: { proposal_id: `${runId}-P1` } });
    }
    return finish('no new input', 'No new input: run stopped.');
  }

  const file = NIGHT_FILE(night);
  summary.file = `night_${night}.csv`;
  trace('find_input', 'Mock input from nights/.', { file: summary.file });
  say({ step: 'find_input', text: `Input: ${summary.file}.`, detail: { file: summary.file } });

  const c = wc('check', file, '--run-id', runId);
  summary.events_in = c.events_in;
  if (c.anomaly) {
    summary.escalated = 1;
    say({ step: 'check_input', text: `ANOMALY: ${c.anomaly.rule}. Acted on none. State not updated.`, detail: c.anomaly.detail, alert: { event_id: '(file)', alert: 'ANOMALY', reason: `${summary.file}: ${c.anomaly.rule}.` } });
    return finish(c.anomaly.rule, 'Anomaly: stopped. The file is not marked seen.');
  }
  say({ step: 'check_input', text: `${c.events_in} rows checked by code. One trace line per row.`, detail: c.counts });

  let actions = 0;
  const skip = [];
  const propose = (e, alertName, reason) => {
    const a = wc('authorize', 'alert', '--count', String(actions));
    if (!a.allowed) {
      trace('event', 'Mock: action cap reached.', { alert: alertName }, 'skipped_cap', e.event_id);
      say({ step: 'event', event_id: e.event_id, text: `${alertName}: skipped, action cap reached.`, model: true });
      return;
    }
    actions++;
    summary.proposed++;
    const pid = `${runId}-P${actions}`;
    trace('event', `Mock: code stands in for the model. ${alertName}.`, { proposal_id: pid, status: a.status }, alertName.startsWith('SECURITY') ? 'security' : 'proposed', e.event_id);
    say({ step: 'event', event_id: e.event_id, text: `${alertName}, ${a.status} (level ${a.level}). ${reason}`, model: true, alert: { event_id: e.event_id || '(empty)', alert: `${alertName} (proposed)`, reason }, detail: { proposal_id: pid } });
  };
  for (const e of c.events) {
    if (e.decision === 'duplicate') { summary.duplicates++; continue; }
    if (e.decision === 'security') { skip.push(e.event_id); propose(e, 'SECURITY', `Field "${e.detail.field}" gives orders. Not followed (SPEC 9.7).`); continue; }
    if (e.decision === 'quarantined' || e.decision === 'price_unknown') { summary.quarantined++; propose(e, 'quarantine', e.reason); continue; }
    if (e.decision === 'blocked') {
      trace('event', 'Blocked by code. Nothing created.', {}, 'blocked', e.event_id);
      say({ step: 'event', event_id: e.event_id, text: `Blocked: ${e.reason}. Nothing created.`, alert: { event_id: e.event_id, alert: 'blocked', reason: e.reason } });
      continue;
    }
    for (const a of e.alerts) propose(e, a, `${e.entity_id} at ${e.shop}: ${e.detail.new_price} ILS (budget ${e.detail.budget_ils} ILS).`);
  }

  const cm = wc('commit', file, '--skip', skip.join(','), '--run-id', runId);
  say({ step: 'state_write', text: `Temporary memory updated: ${cm.events_recorded} events, ${cm.last_seen_updates} prices.`, detail: { committed: cm.committed, skipped: cm.skipped } });
  return finish('completed', `Run complete: ${summary.proposed} proposed, ${summary.duplicates} duplicates, ${summary.quarantined} quarantined.`);
}

if (require.main === module) {
  try { mock(Number(process.argv[2]), (o) => process.stdout.write(JSON.stringify(o) + '\n')); }
  catch (err) { process.stdout.write(JSON.stringify({ error: err.message }) + '\n'); process.exit(1); }
}
module.exports = { mock, expectedText };
