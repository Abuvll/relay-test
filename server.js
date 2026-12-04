// Multi-provider reachability and receipt-extraction test for an Ethiopian egress IP.
// Not an open proxy: https only, a fixed host allowlist (host and port), GET only, no redirects
// followed, token required, rate limited, reads capped. /check returns the full details of the
// receipt you ask for, to the holder of TEST_TOKEN.
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { checkExpectations, finalise, shapeFingerprint } from './receipt.js';
import { interpret } from './extract.js';
import { isPdf } from './pdf.js';
import {
  PROVIDERS,
  allRoots,
  isAllowedUrl,
  matchesExpectation,
  plan,
  publicProviders,
  restrictedEnabled,
} from './providers.js';

const PORT = Number(process.env.PORT) || 3000;
const TOKEN = process.env.TEST_TOKEN || '';
const VERSION = '0.5.0';
const UA = `relay-reachability-test/${VERSION}`;
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 64 * 1024;
const MAX_OUTBOUND_PER_MIN = 60;
const PROBE_BATCH = 8;

const digest = (s) => createHash('sha256').update(s).digest();
const safeEqual = (a, b) => timingSafeEqual(digest(a), digest(b));

// Receipts already used to confirm an order. In memory only: cleared on restart.
// Only a hash of provider and receipt number is kept.
const claims = new Map();

const hits = [];
function allowOutbound() {
  const now = Date.now();
  while (hits.length && now - hits[0] > 60_000) hits.shift();
  if (hits.length >= MAX_OUTBOUND_PER_MIN) return false;
  hits.push(now);
  return true;
}

async function readBuf(res, limit) {
  const reader = res.body?.getReader();
  if (!reader) return { body: Buffer.alloc(0), bytes: 0 };
  const chunks = [];
  let bytes = 0;
  while (bytes < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    bytes += value.length;
  }
  await reader.cancel().catch(() => {});
  return { body: Buffer.concat(chunks).subarray(0, limit), bytes };
}

const errCode = (err) => (err?.name === 'TimeoutError' ? 'timeout' : err?.cause?.code || err?.code || 'fetch_failed');

// ---------- host reachability (the quick check) ----------
async function probeHost(rawUrl) {
  const started = Date.now();
  const out = { url: rawUrl, reachable: false };
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ...out, error: 'invalid_url' };
  }
  if (!isAllowedUrl(u)) return { ...out, error: 'not_allowed' };
  if (!allowOutbound()) return { ...out, error: 'rate_limited' };
  try {
    const res = await fetch(u, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'user-agent': UA, accept: '*/*' },
    });
    const { body, bytes } = await readBuf(res, MAX_BYTES);
    out.reachable = true;
    out.status = res.status;
    out.content_type = res.headers.get('content-type');
    out.bytes_read = bytes; // capped at 64 KB
    const loc = res.headers.get('location');
    if (loc) {
      try {
        out.location_host = new URL(loc, u).hostname;
      } catch {
        out.location_host = 'unparseable';
      }
    }
    if (res.status >= 400) out.preview = body.toString('utf8').replace(/\s+/g, ' ').replace(/\d/g, '#').slice(0, 160);
  } catch (err) {
    out.error = errCode(err);
  }
  out.ms = Date.now() - started;
  return out;
}

async function egressIp() {
  try {
    const res = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(5000) });
    return (await res.json()).ip ?? null;
  } catch {
    return null;
  }
}

// ---------- one provider request ----------
async function fetchPlan(p) {
  const started = Date.now();
  try {
    const res = await fetch(p.url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(p.timeout_ms),
      headers: { 'user-agent': UA, accept: '*/*', ...p.headers },
    });
    const { body, bytes } = await readBuf(res, p.max_bytes);
    return {
      http_status: res.status,
      content_type: res.headers.get('content-type'),
      location_host: (() => {
        const loc = res.headers.get('location');
        if (!loc) return null;
        try {
          return new URL(loc, p.url).hostname;
        } catch {
          return 'unparseable';
        }
      })(),
      body,
      bytes,
      truncated: bytes >= p.max_bytes,
      ms: Date.now() - started,
      text: isPdf(body) ? '' : body.toString('utf8'),
    };
  } catch (err) {
    return { error: errCode(err), ms: Date.now() - started };
  }
}

function sourceBlock(p, cap, extra = {}) {
  return {
    host: new URL(p.url).host,
    format: p.format,
    adapter_version: `${p.provider}@${VERSION}-experimental`,
    fetched_at: new Date().toISOString(),
    http_status: cap.http_status ?? null,
    content_type: cap.content_type ?? null,
    bytes: cap.bytes ?? null,
    truncated: cap.truncated ?? false,
    ms: cap.ms ?? null,
    redirect_host: cap.location_host ?? null,
    shape_fingerprint: cap.text && /<[a-z]/i.test(cap.text) ? shapeFingerprint(cap.text) : null,
    ...extra,
  };
}

const preview = (text) => String(text).replace(/\s+/g, ' ').slice(0, 600);

// Plan, fetch, interpret. Returns { rejected } | { unreachable } | { p, cap, result }.
async function execute(providerId, input) {
  const p = plan(providerId, input, process.env);
  if (!p.ok) return { rejected: p };
  if (!allowOutbound()) return { limited: true };
  const cap = await fetchPlan(p);
  if (cap.error) return { unreachable: true, p, cap };
  const result = await interpret(p.adapter, cap, p.ctx);
  return { p, cap, result };
}

// ---------- /check ----------
async function handleCheck(body) {
  const providerId = String(body.provider ?? '');
  const base = {
    id: 'chk_' + randomBytes(5).toString('hex'),
    checked_at: new Date().toISOString(),
    provider: providerId,
    maturity: PROVIDERS[providerId]?.maturity ?? null,
  };
  const x = await execute(providerId, body);
  if (x.rejected) return [400, { ...base, status: 'rejected_input', error: x.rejected.error, hint: x.rejected.hint }];
  if (x.limited) return [429, { ...base, status: 'failed', reason_codes: ['relay.rate_limited'] }];
  if (x.unreachable) {
    return [502, { ...base, status: 'failed', outcome: 'provider_unreachable', receipt_found: null, reason_codes: ['provider.unreachable:' + x.cap.error], source: sourceBlock(x.p, x.cap) }];
  }
  const { p, cap, result } = x;
  const extra = {};
  if (body.include_pdf === true && isPdf(cap.body)) {
    if (cap.body.length <= 1_000_000) extra.pdf_base64 = cap.body.toString('base64');
    else extra.pdf_note = 'pdf_too_large_to_include';
  }
  const showPreview = !['receipt_found', 'not_found'].includes(result.outcome) && cap.text;
  return [
    200,
    {
      ...base,
      status: 'completed',
      outcome: result.outcome,
      receipt_found: result.outcome === 'receipt_found' ? true : result.outcome === 'not_found' ? false : null,
      reason_codes: result.reason_codes,
      receipt: result.receipt ?? null,
      parse: result.parse ?? null,
      fields_raw: result.fields_raw ?? null,
      source: sourceBlock(p, cap, extra),
      ...(result.raw_text ? { raw_text: result.raw_text } : {}),
      ...(showPreview ? { body_preview: preview(cap.text) } : {}),
    },
  ];
}

// ---------- /probe-all: a fake reference per provider, compared with what Cheki recorded ----------
async function runProbe(id) {
  const spec = PROVIDERS[id]?.probe;
  const name = PROVIDERS[id]?.name;
  if (!spec) return { provider: id, name, skipped: 'no_probe' };
  if (spec.needs_restricted && !restrictedEnabled(spec.needs_restricted)) return { provider: id, name, skipped: 'restricted_adapter_disabled' };
  const p = plan(id, spec.input, process.env);
  if (!p.ok) return { provider: id, name, skipped: 'plan_failed:' + p.error };
  if (!allowOutbound()) return { provider: id, name, skipped: 'rate_limited' };
  const cap = await fetchPlan({ ...p, timeout_ms: 10_000 });
  if (cap.error) return { provider: id, name, host: new URL(p.url).host, reachable: false, error: cap.error, ms: cap.ms };
  const text = cap.text || '';
  const result = await interpret(p.adapter, cap, p.ctx);
  return {
    provider: id,
    name,
    host: new URL(p.url).host,
    reachable: true,
    http_status: cap.http_status,
    content_type: cap.content_type,
    bytes: cap.bytes,
    ms: cap.ms,
    expected: Object.keys(spec.expect).length ? spec.expect : 'not observed before: this run records it',
    matches_expected: matchesExpectation(spec.expect, { status: cap.http_status, content_type: cap.content_type, body: text }),
    adapter_outcome: result.outcome,
    reason_codes: result.reason_codes,
    body_preview: preview(text).slice(0, 200),
  };
}

async function probeAll() {
  const ids = Object.keys(PROVIDERS);
  const results = [];
  for (let i = 0; i < ids.length; i += PROBE_BATCH) {
    results.push(...(await Promise.all(ids.slice(i, i + PROBE_BATCH).map(runProbe))));
  }
  const ran = results.filter((r) => !r.skipped);
  return {
    results,
    summary: {
      providers: ids.length,
      probed: ran.length,
      reachable: ran.filter((r) => r.reachable).length,
      unreachable: ran.filter((r) => !r.reachable).map((r) => r.provider),
      matches_expected: ran.filter((r) => r.matches_expected === true).map((r) => r.provider),
      differs_from_expected: ran.filter((r) => r.matches_expected === false).map((r) => r.provider),
      recorded_only: ran.filter((r) => r.reachable && r.matches_expected === null).map((r) => r.provider),
      skipped: results.filter((r) => r.skipped).map((r) => `${r.provider}: ${r.skipped}`),
    },
  };
}

// ---------- optional /verify: extract, then compare with an expectation ----------
async function handleVerify(body) {
  const providerId = typeof body.provider === 'string' && PROVIDERS[body.provider] ? body.provider : 'telebirr';
  const amount = Number(String(body.amount ?? '').replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return [400, { error: 'invalid_amount' }];
  const receiver = typeof body.receiver === 'string' ? body.receiver.trim().slice(0, 120) : '';
  const account = typeof body.expected_account === 'string' ? body.expected_account.trim().slice(0, 40) : typeof body.account === 'string' && providerId === 'telebirr' ? body.account.trim().slice(0, 40) : '';
  if (!receiver && !account) return [400, { error: 'expectation_incomplete', hint: 'Give the expected receiver name and/or account.' }];
  const expect = {
    amount_santim: Math.round(amount * 100),
    tolerance_santim: Math.round(Math.max(0, Number(body.tolerance) || 0) * 100),
    max_age_minutes: Number(body.max_age_minutes) > 0 ? Number(body.max_age_minutes) : undefined,
    receiver,
    account,
  };
  const claim = body.claim === true;
  const base = {
    id: 'ver_' + randomBytes(5).toString('hex'),
    checked_at: new Date().toISOString(),
    provider: providerId,
    dry_run: !claim,
    provider_maturity: PROVIDERS[providerId].maturity,
  };
  const x = await execute(providerId, body);
  if (x.rejected) return [400, { ...base, status: 'rejected_input', error: x.rejected.error, hint: x.rejected.hint }];
  if (x.limited) return [429, { ...base, status: 'failed', verdict: null, reason_codes: ['relay.rate_limited'] }];
  if (x.unreachable) return [502, { ...base, status: 'failed', verdict: null, reason_codes: ['provider.unreachable:' + x.cap.error], source: sourceBlock(x.p, x.cap) }];

  const { p, cap, result } = x;
  if (result.outcome === 'not_found') {
    return [200, { ...base, status: 'completed', verdict: 'not_confirmed', reason_codes: ['receipt.not_found'], claimed: false, checks: [{ name: 'receipt_exists', result: 'failed', reason: 'receipt.not_found' }], source: sourceBlock(p, cap) }];
  }
  if (!['receipt_found', 'unreadable'].includes(result.outcome) || !result.receipt) {
    return [502, { ...base, status: 'failed', verdict: null, reason_codes: result.reason_codes.length ? result.reason_codes : ['provider.' + result.outcome], source: sourceBlock(p, cap) }];
  }

  const xr = { receipt_found: result.outcome === 'receipt_found', reason_codes: result.reason_codes, receipt: result.receipt };
  const checks = checkExpectations(xr, expect);
  const key = createHash('sha256').update(`${providerId}:${String(p.ref).toUpperCase()}`).digest('hex');
  const claimCheck = !xr.receipt_found
    ? { name: 'unique_claim', result: 'not_evaluated', reason: 'skipped' }
    : claims.has(key)
      ? { name: 'unique_claim', result: 'failed', reason: 'expect.already_claimed' }
      : { name: 'unique_claim', result: 'passed' };
  checks.splice(checks.length - 2, 0, claimCheck);

  const { verdict, reason_codes } = finalise(checks);
  let claimed = false;
  if (claim && verdict === 'confirmed') {
    claims.set(key, new Date().toISOString());
    claimed = true;
  }
  return [200, { ...base, status: 'completed', verdict, reason_codes, claimed, checks, receipt: result.receipt, parse: result.parse, source: sourceBlock(p, cap) }];
}

async function readJson(req, limit = 4096) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('too_large');
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new Error('bad_json');
  }
}

function send(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj, null, 2));
}

// ---------- the page ----------
// Note: the script below is String.raw and must not contain a template placeholder or a backtick.
const PAGE_HEAD = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relay test</title>
<style>
body{font-family:system-ui,sans-serif;margin:16px;max-width:760px}
input,button,select{font-size:16px;padding:10px;margin:4px 0;width:100%;box-sizing:border-box}
label.c{display:flex;gap:8px;align-items:center;font-size:14px;margin:2px 0}
label.c input{width:auto;margin:0}
pre{background:#f2f2f2;padding:10px;overflow-x:auto;white-space:pre-wrap;word-break:break-word}
small{color:#666}
h3{margin:18px 0 4px}
@media (prefers-color-scheme: dark){body{background:#111;color:#eee}pre{background:#222}input,select{background:#222;color:#eee}small{color:#aaa}}
</style></head><body>
<h2>Relay test <small>v${VERSION}</small></h2>
<input id="token" type="password" placeholder="Test token" autocomplete="off">
<h3>1. Hosts</h3>
<button id="run">Check all provider hosts</button>
<input id="url" type="url" placeholder="One URL on an allowed host">
<button id="one">Check one URL</button>
<h3>2. Every provider, no receipt needed</h3>
<small>Sends one made-up reference to each provider and compares the answer with what Cheki recorded.</small>
<button id="probeall">Probe all providers</button>
<h3>3. One receipt</h3>
<select id="prov"></select>
<small id="note"></small>
<div id="fields"></div>
<label class="c"><input type="checkbox" id="pdf"> Include the PDF in the output (PDF providers)</label>
<label class="c"><input type="checkbox" id="bua"> Send a browser User-Agent</label>
<button id="get">Get receipt details</button>
<h3>4. Report</h3>
<small>Builds a table from this session. It holds outcomes and field names only, no names or numbers.</small>
<button id="report">Build compatibility report</button>
<button id="copy">Copy output</button>
<pre id="out">Results appear here.</pre>
`;

const PAGE_SCRIPT = String.raw`
var out = document.getElementById('out');
var session = { ip: null, probe: {}, receipt: {} };
function el(id) { return document.getElementById(id); }
function headers(json) {
  var h = { 'x-test-token': el('token').value };
  if (json) h['content-type'] = 'application/json';
  return h;
}
async function call(path, method, body) {
  out.textContent = 'Running...';
  try {
    var opts = { method: method, headers: headers(!!body) };
    if (body) opts.body = JSON.stringify(body);
    var r = await fetch(path, opts);
    var j = await r.json();
    out.textContent = JSON.stringify(j, null, 2);
    return j;
  } catch (e) {
    out.textContent = 'Request failed: ' + e.message;
    return null;
  }
}
var sel = el('prov');
PROVIDERS.forEach(function (p) {
  var o = document.createElement('option');
  o.value = p.id;
  o.textContent = p.name + (p.restricted ? ' (restricted)' : '') + (p.maturity === 'discovery' ? ' (capture only)' : '');
  sel.appendChild(o);
});
function current() { return PROVIDERS.filter(function (p) { return p.id === sel.value; })[0]; }
function draw() {
  var p = current();
  el('note').textContent = p.notes + (p.restricted && !p.enabled ? ' [disabled on this server]' : '');
  var box = el('fields');
  box.innerHTML = '';
  p.inputs.forEach(function (f) {
    var i = document.createElement('input');
    i.id = 'f_' + f.name;
    i.placeholder = f.label;
    i.autocomplete = 'off';
    box.appendChild(i);
  });
  if (p.needs_confirm) {
    var l = document.createElement('label');
    l.className = 'c';
    l.innerHTML = '<input type="checkbox" id="f_confirm"> I know this link allows only about five views';
    box.appendChild(l);
  }
}
sel.onchange = draw;
draw();

el('run').onclick = async function () {
  var j = await call('/run', 'GET');
  if (j && j.egress_ip) session.ip = j.egress_ip;
};
el('one').onclick = function () { call('/fetch?url=' + encodeURIComponent(el('url').value), 'GET'); };
el('probeall').onclick = async function () {
  var j = await call('/probe-all', 'GET');
  if (!j || !j.results) return;
  session.ip = j.egress_ip || session.ip;
  j.results.forEach(function (r) { session.probe[r.provider] = r; });
};
el('get').onclick = async function () {
  var p = current();
  var body = { provider: p.id };
  p.inputs.forEach(function (f) { body[f.name] = el('f_' + f.name).value; });
  if (p.needs_confirm) body.confirm_limited_views = !!el('f_confirm').checked;
  if (el('pdf').checked) body.include_pdf = true;
  if (el('bua').checked) body.browser_ua = true;
  var j = await call('/check', 'POST', body);
  if (j && j.provider) session.receipt[p.id] = j;
};
el('copy').onclick = function () {
  navigator.clipboard.writeText(out.textContent).then(function () {
    el('copy').textContent = 'Copied';
    setTimeout(function () { el('copy').textContent = 'Copy output'; }, 1500);
  });
};
function cell(s) { return String(s == null ? '-' : s).replace(/[|]/g, '/'); }
el('report').onclick = function () {
  var rows = ['# Relay compatibility report', '', 'Generated ' + new Date().toISOString() + ', egress IP ' + (session.ip || 'not checked'), '',
    '| Provider | Maturity | Host answered | Unknown-reference answer | Real receipt | Missing fields | Totals add up |',
    '| --- | --- | --- | --- | --- | --- | --- |'];
  PROVIDERS.forEach(function (p) {
    var pr = session.probe[p.id];
    var rc = session.receipt[p.id];
    var reach = '-';
    var shape = '-';
    if (pr) {
      if (pr.skipped) { reach = 'skipped'; shape = pr.skipped; }
      else if (!pr.reachable) { reach = 'NO (' + pr.error + ')'; }
      else {
        reach = 'yes, ' + pr.http_status + ' in ' + pr.ms + ' ms';
        shape = pr.matches_expected === true ? 'matches Cheki' : pr.matches_expected === false ? 'DIFFERENT: ' + pr.http_status + ' ' + (pr.content_type || '') : 'recorded: ' + pr.http_status + ' ' + (pr.content_type || '');
      }
    }
    var real = '-';
    var missing = '-';
    var totals = '-';
    if (rc) {
      real = rc.outcome || rc.status;
      if (rc.reason_codes && rc.reason_codes.length) real += ' (' + rc.reason_codes.join(', ') + ')';
      if (rc.parse) {
        missing = rc.parse.fields_missing ? (rc.parse.fields_missing.join(', ') || 'none') : '-';
        totals = rc.parse.totals_consistent === null || rc.parse.totals_consistent === undefined ? 'n/a' : String(rc.parse.totals_consistent);
      }
    }
    if (pr || rc) rows.push('| ' + [p.name, p.maturity, reach, shape, real, missing, totals].map(cell).join(' | ') + ' |');
  });
  out.textContent = rows.join('\n');
};
`;

function pageHtml() {
  // "<" is escaped so provider text can never close the script tag.
  const data = JSON.stringify(publicProviders(process.env)).replace(/</g, '\\u003c');
  return `${PAGE_HEAD}<script>var PROVIDERS=${data};${PAGE_SCRIPT}</script></body></html>`;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /health') return send(res, 200, { ok: true, version: VERSION });
    if (route === 'GET /') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      return res.end(pageHtml());
    }

    // Everything below needs the token. If TEST_TOKEN is unset, nothing runs.
    const supplied = req.headers['x-test-token'];
    if (!TOKEN || typeof supplied !== 'string' || !safeEqual(supplied, TOKEN)) {
      return send(res, 401, { error: 'unauthorized' });
    }

    switch (route) {
      case 'GET /providers':
        return send(res, 200, { version: VERSION, providers: publicProviders(process.env) });
      case 'GET /run': {
        const [ip, results] = await Promise.all([
          egressIp(),
          Promise.all(allRoots().map(async ({ name, url: u }) => ({ name, ...(await probeHost(u)) }))),
        ]);
        return send(res, 200, { checked_at: new Date().toISOString(), egress_ip: ip, results });
      }
      case 'GET /fetch': {
        const target = url.searchParams.get('url') || '';
        return send(res, 200, { checked_at: new Date().toISOString(), result: await probeHost(target) });
      }
      case 'GET /probe-all': {
        const [ip, probed] = await Promise.all([egressIp(), probeAll()]);
        return send(res, 200, { checked_at: new Date().toISOString(), version: VERSION, egress_ip: ip, ...probed });
      }
      case 'POST /check': {
        const [status, payload] = await handleCheck(await readJson(req));
        return send(res, status, payload);
      }
      case 'POST /receipt': {
        // v0.4 route, kept: Telebirr only.
        const b = await readJson(req);
        const [status, payload] = await handleCheck({ provider: 'telebirr', receipt: b.receipt });
        return send(res, status, payload);
      }
      case 'POST /verify': {
        const [status, payload] = await handleVerify(await readJson(req));
        return send(res, status, payload);
      }
      case 'POST /reset': {
        const cleared = claims.size;
        claims.clear();
        return send(res, 200, { cleared });
      }
      default:
        return send(res, 404, { error: 'not_found' });
    }
  } catch (err) {
    if (err?.message === 'bad_json') return send(res, 400, { error: 'bad_json' });
    if (err?.message === 'too_large') return send(res, 413, { error: 'too_large' });
    return send(res, 500, { error: 'internal_error' });
  }
});

export { server };

server.listen(PORT, '0.0.0.0', () => {
  console.log(`relay test ${VERSION} listening on ${PORT}` + (TOKEN ? '' : ' (TEST_TOKEN not set: all checks disabled)'));
});
