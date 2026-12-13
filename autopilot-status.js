// ShopIQ Autopilot status: reads the files the feed and the wake leave, and computes what the Autopilot tab shows.
// Code computes every status and number (thresholds in config/observability.json). The page only displays them.
// Read only. It never writes. shopiq-bridge.js serves it under /autopilot/.
'use strict';
const fs = require('fs');
const path = require('path');
const { parseCsv } = require('./wake-compare.js');

const RUN_ID = /^run-\d{8}-\d{6}$/;
const EVENT_ID = /^[A-Za-z0-9_-]{1,40}$/;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// "20261213-200708" or "run-20261213-200708" -> { day: "December 13, 2026", time: "December 13, 2026 20:07:08" }
function fromStamp(s) {
  const m = String(s).match(/(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
  if (!m) return { day: '', time: '' };
  const day = `${MONTHS[Number(m[2]) - 1]} ${m[3]}, ${m[1]}`;
  return { day, time: `${day} ${m[4]}:${m[5]}:${m[6]}` };
}

function status(root) {
  const R = (...p) => path.join(root, ...p);
  const read = (f, d = '') => { try { return fs.readFileSync(f, 'utf8'); } catch { return d; } };
  const json = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
  const csv = (f) => { const t = read(f); return t.trim() ? parseCsv(t) : []; };
  const jsonl = (f) => read(f).split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const list = (dir, re) => { try { return fs.readdirSync(dir).filter((f) => re.test(f)).sort(); } catch { return []; } };
  const obs = json(R('config', 'observability.json'), {});
  const required = obs.required_trace_steps || ['find_input', 'stop'];

  // Which scheduler log belongs to which run, with the CLI result (refused tools, errors).
  function schedulerInfo() {
    const out = {};
    for (const f of list(R('output', 'logs'), /^scheduler_\d{8}-\d{6}\.log$/)) {
      const text = read(R('output', 'logs', f));
      const id = (text.match(/^run_id (run-\d{8}-\d{6})/m) || [])[1];
      if (!id) continue;
      const line = text.split('\n').find((l) => l.startsWith('{"'));
      let cli = null;
      try { cli = JSON.parse(line); } catch { cli = null; }
      out[id] = { log: `output/logs/${f}`, denials: cli && Array.isArray(cli.permission_denials) ? cli.permission_denials.length : null, cli_error: cli ? Boolean(cli.is_error) : null, cli_subtype: cli ? cli.subtype : null };
    }
    return out;
  }

  function trace(runId, mock = false) {
    if (!RUN_ID.test(runId)) throw new Error('run_id must look like run-YYYYMMDD-HHMMSS.');
    const f = mock ? R('mock_runs', runId, 'logs', `${runId}.jsonl`) : R('output', 'logs', `${runId}.jsonl`);
    return jsonl(f);
  }

  function runs() {
    const log = csv(R('output', 'run_log.csv'));
    const sched = schedulerInfo();
    const ids = new Set([...log.map((r) => r.run_id), ...list(R('output', 'logs'), /^run-\d{8}-\d{6}\.jsonl$/).map((f) => f.replace('.jsonl', ''))]);
    const cap = obs.wake_cap_usd || 0.5;
    return [...ids].filter((id) => RUN_ID.test(id)).sort().reverse().map((id) => {
      const row = log.find((r) => r.run_id === id) || {};
      const t = trace(id);
      const steps = t.map((l) => l.step);
      const call = t.find((l) => l.step === 'tool_call');
      const start = t.find((l) => l.step === 'start');
      const s = sched[id] || {};
      const byScheduler = Boolean(start && start.detail && start.detail.by === 'scheduler');
      const cost = call && call.cost_usd !== '' ? Number(call.cost_usd) : null;
      const missing = t.length ? required.filter((x) => !steps.includes(x)) : required;
      const problems = [];
      let level = 'ok';
      const fail = (p) => { problems.push(p); level = 'failed'; };
      const warn = (p) => { problems.push(p); if (level === 'ok') level = 'warning'; };
      if (call && call.detail && Number(call.detail.exit_code) !== 0) fail(`exit code ${call.detail.exit_code}`);
      if (s.cli_error) fail(`CLI error (${s.cli_subtype})`);
      if (!row.run_id) fail('no line in run_log.csv');
      if (!steps.includes('stop')) fail('no stop line in the trace');
      const softMissing = missing.filter((x) => x !== 'stop');
      if (softMissing.length && steps.includes('stop') && !(row.stopped_reason || '').includes('paused')) warn(`missing trace steps: ${softMissing.join(', ')}`);
      if (s.denials) warn(`${s.denials} refused tool(s)`);
      if (cost !== null && cost >= (obs.cost_warning_share_of_cap || 0.8) * cap) warn(`cost ${cost.toFixed(3)} USD is near the ${cap} USD cap`);
      return {
        run_id: id, time: fromStamp(id).time, source: byScheduler ? 'scheduler' : 'session',
        file: row.file || '', events_in: row.events_in || '', duplicates: row.duplicates || '', quarantined: row.quarantined || '',
        proposed: row.proposed || '', escalated: row.escalated || '', stopped_reason: row.stopped_reason || '',
        cost_usd: cost, trace_lines: t.length, code_version: start && start.detail ? start.detail.code_version || '' : '',
        scheduler_log: s.log || '', refused_tools: s.denials === undefined ? null : s.denials, status: level, problems,
      };
    });
  }

  function feedRuns() {
    const cap = obs.feed_cap_usd || 0.2;
    return csv(R('output', 'feed_log.csv')).reverse().map((r) => {
      const t = jsonl(R('output', 'logs', `feed_${r.stamp}.jsonl`));
      const cost = r.total_cost_usd === '' || isNaN(Number(r.total_cost_usd)) ? null : Number(r.total_cost_usd);
      const problems = [];
      let level = 'ok';
      if (String(r.file).startsWith('failed')) { level = 'failed'; problems.push(r.file); }
      else if (r.file === 'paused') { level = 'paused'; problems.push('kill switch on'); }
      else {
        if (Number(r.unknown) > (obs.feed_max_unknown ?? 2)) { level = 'warning'; problems.push(`${r.unknown} prices unknown`); }
        if (Number(r.rejected) > 0) { level = 'warning'; problems.push(`${r.rejected} rows rejected`); }
        if (cost !== null && cost >= (obs.cost_warning_share_of_cap || 0.8) * cap) { level = 'warning'; problems.push(`cost near the ${cap} USD cap`); }
      }
      return { stamp: r.stamp, time: fromStamp(r.stamp).time, rows_written: r.rows_written, unknown: r.unknown, rejected: r.rejected, file: r.file, cost_usd: cost, trace_lines: t.length, code_version: t[0] ? t[0].code_version || '' : '', status: level, problems };
    });
  }

  function feedQuality() {
    const n = obs.feed_quality_runs || 7;
    const traces = list(R('output', 'logs'), /^feed_\d{8}-\d{6}\.jsonl$/).slice(-n);
    const per = {};
    for (const f of traces) for (const l of jsonl(R('output', 'logs', f))) {
      const q = per[l.key] || (per[l.key] = { key: l.key, url: l.url, written: 0, unknown: 0, rejected: 0, last_reason: '' });
      q[l.result] = (q[l.result] || 0) + 1;
      if (l.result !== 'written') q.last_reason = l.reason;
    }
    return { runs_counted: traces.length, sources: Object.values(per) };
  }

  function costs() {
    const days = {};
    const add = (day, kind, v) => { if (!day || v === null || isNaN(v)) return; days[day] = days[day] || { day, wake: 0, feed: 0 }; days[day][kind] += v; };
    for (const r of csv(R('output', 'cost_log.csv'))) add(fromStamp(r.stamp).day, 'wake', r.total_cost_usd === '' ? null : Number(r.total_cost_usd));
    for (const r of csv(R('output', 'feed_log.csv'))) add(fromStamp(r.stamp).day, 'feed', r.total_cost_usd === '' ? null : Number(r.total_cost_usd));
    const rows = Object.values(days).sort((a, b) => Date.parse(b.day) - Date.parse(a.day));
    const sum = (arr, k) => arr.reduce((s, d) => s + d[k], 0);
    const last7 = rows.filter((d) => Date.now() - Date.parse(d.day) < 7 * 864e5);
    return { per_day: rows, last_7_days: { wake: sum(last7, 'wake'), feed: sum(last7, 'feed') }, total: { wake: sum(rows, 'wake'), feed: sum(rows, 'feed') } };
  }

  function alerts() {
    return read(R('output', 'alerts.md')).split('\n').filter((l) => /^\|\s*[A-Z][a-z]+ \d{2}, \d{4}/.test(l)).map((l) => {
      const c = l.split('|').slice(1, -1).map((x) => x.trim());
      return { time: c[0], run_id: c[1], event_id: c[2], alert: c[3], reason: c.slice(4).join(' | ') };
    }).reverse();
  }

  function latestDigest() {
    const files = list(R('output'), /^digest_.+\.md$/).map((f) => ({ f, m: fs.statSync(R('output', f)).mtimeMs })).sort((a, b) => b.m - a.m);
    return files.length ? { file: `output/${files[0].f}`, text: read(R('output', files[0].f)) } : { file: '', text: '' };
  }

  function drill(eventId) {
    if (!EVENT_ID.test(eventId)) throw new Error('event_id has characters that are not allowed.');
    const traceLines = [];
    for (const f of list(R('output', 'logs'), /^run-\d{8}-\d{6}\.jsonl$/)) for (const l of jsonl(R('output', 'logs', f))) if (l.event_id === eventId) traceLines.push(l);
    const inboxRows = [];
    for (const f of list(R('inbox'), /\.csv$/)) for (const r of csv(R('inbox', f))) if (r.event_id === eventId) inboxRows.push({ file: `inbox/${f}`, row: r });
    let feed = null;
    const m = eventId.match(/^FEED-(\d{8}-\d{6})-\d+$/);
    if (m) {
      const run = csv(R('output', 'feed_log.csv')).find((r) => r.stamp === m[1]) || null;
      const line = jsonl(R('output', 'logs', `feed_${m[1]}.jsonl`)).find((l) => l.event_id === eventId) || null;
      feed = { stamp: m[1], time: fromStamp(m[1]).time, run, trace: line, source_url: line ? line.url : (inboxRows[0] ? inboxRows[0].row.source : '') };
    }
    return {
      event_id: eventId,
      alerts: alerts().filter((a) => a.event_id === eventId),
      proposals: csv(R('output', 'proposed_actions.csv')).filter((p) => p.event_id === eventId),
      trace: traceLines, inbox: inboxRows, feed,
      source_url: feed ? feed.source_url : (inboxRows[0] ? inboxRows[0].row.source : ''),
    };
  }

  function health(tasks) {
    const r = runs();
    const f = feedRuns();
    const last = json(R('state', 'last_run.json'), {});
    const hours = last.at_utc ? Math.round(((Date.now() - Date.parse(last.at_utc)) / 36e5) * 10) / 10 : null;
    const stale = obs.stale_after_hours || 26;
    const feedAge = (() => { try { return Math.round(((Date.now() - fs.statSync(R('output', 'feed_log.csv')).mtimeMs) / 36e5) * 10) / 10; } catch { return null; } })();
    const paused = fs.existsSync(R('control', 'PAUSE'));
    const items = [];
    const item = (name, level, text) => items.push({ name, level, text });
    const lastWake = r[0];
    item('Wake', !lastWake ? 'failed' : lastWake.status, lastWake ? `${lastWake.time}: ${lastWake.stopped_reason || 'no stop reason'}${lastWake.problems.length ? ' (' + lastWake.problems.join('; ') + ')' : ''}` : 'no run yet');
    const lastFeed = f[0];
    item('Feed', !lastFeed ? 'warning' : lastFeed.status === 'paused' ? 'warning' : lastFeed.status, lastFeed ? `${lastFeed.time}: ${lastFeed.rows_written} rows, ${lastFeed.unknown} unknown${lastFeed.problems.length ? ' (' + lastFeed.problems.join('; ') + ')' : ''}` : 'no feed run yet');
    item('Last wake age', hours === null ? 'warning' : hours > stale ? 'failed' : 'ok', hours === null ? 'unknown' : `${hours} hours ago (limit ${stale})`);
    item('Last feed age', feedAge === null ? 'warning' : feedAge > stale ? 'failed' : 'ok', feedAge === null ? 'unknown' : `${feedAge} hours ago (limit ${stale})`);
    item('Kill switch', paused ? 'warning' : 'ok', paused ? 'ON: the 06:30 feed and the 07:00 wake will stop' : 'off');
    item('Empty runs in a row', (last.empty_runs || 0) >= 2 ? 'warning' : 'ok', String(last.empty_runs || 0));
    for (const t of tasks || []) if (t.checking) item('Tasks', 'warning', 'checking the scheduled tasks; shown on the next refresh'); else item(`Task ${t.name}`, t.error ? 'warning' : t.state === 'Disabled' ? 'warning' : Number(t.last_result) !== 0 && Number(t.last_result) !== 267011 ? 'failed' : 'ok', t.error ? t.error : `${t.state}, last result ${t.last_result}, next run ${t.next_run}`);
    const order = { failed: 3, warning: 2, paused: 1, ok: 0 };
    const overall = items.reduce((w, i) => (order[i.level] > order[w] ? i.level : w), 'ok');
    return { overall, items, paused, empty_runs: last.empty_runs || 0, hours_since_last_wake: hours };
  }

  function snapshots() {
    return list(R('snapshots'), /^\d{8}-\d{6}$/).reverse().map((d) => ({ name: d, ...json(R('snapshots', d, 'manifest.json'), {}) }));
  }
  function mockRuns() {
    return list(R('mock_runs'), /^run-\d{8}-\d{6}$/).reverse().slice(0, 20).map((d) => ({ run_id: d, ...(json(R('mock_runs', d, 'result.json'), {}).summary || {}) }));
  }
  function actions() { return jsonl(R('output', 'logs', 'autopilot_actions.jsonl')).slice(-30).reverse(); }

  function data(tasks) {
    return {
      health: health(tasks), runs: runs(), feed_runs: feedRuns(), feed_quality: feedQuality(), costs: costs(),
      alerts: alerts(), proposals: csv(R('output', 'proposed_actions.csv')).reverse(), digest: latestDigest(),
      cases: csv(R('nights', 'autonomy_cases.csv')), snapshots: snapshots(), mock_runs: mockRuns(), actions: actions(),
    };
  }

  return { data, health, runs, feedRuns, feedQuality, costs, alerts, drill, trace, snapshots };
}

module.exports = { status, fromStamp, RUN_ID, EVENT_ID };
