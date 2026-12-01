// Reachability test + receipt verification prototype for an Ethiopian egress IP.
// Not an open proxy: https only, fixed host allowlist, no redirects followed,
// token required, rate limited. Personal data is never returned: names are masked,
// payer details are dropped, and receipt numbers are masked in every response.
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  RECEIPT_HOST,
  normaliseReceiptNo,
  htmlToTokens,
  parseTokens,
  maskTokensForInspect,
  shapeFingerprint,
  evaluateReceipt,
  finalise,
} from './receipt.js';

const PORT = Number(process.env.PORT) || 3000;
const TOKEN = process.env.TEST_TOKEN || '';
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 64 * 1024;
const RECEIPT_MAX_BYTES = 256 * 1024;
const MAX_OUTBOUND_PER_MIN = 30;

// Host roots used for the quick check. Siinqee is deliberately excluded:
// its links allow only about five views in total, so never probe it.
const TARGETS = {
  telebirr: `https://${RECEIPT_HOST}/`,
  cbe_mb: 'https://mb.cbe.com.et/',
  cbe_receipt: 'https://mbreciept.cbe.com.et/',
  mpesa: 'https://m-pesabusiness.safaricom.et/',
  boa: 'https://cs.bankofabyssinia.com/',
  dashen: 'https://receipts.dashenbanksc.com/',
};
const ALLOWED_HOSTS = new Set(Object.values(TARGETS).map((u) => new URL(u).hostname));

const digest = (s) => createHash('sha256').update(s).digest();
const safeEqual = (a, b) => timingSafeEqual(digest(a), digest(b));

// Receipts already used to confirm an order. In memory only: cleared on restart.
// Only a hash of the receipt number is kept.
const claims = new Map();

const hits = [];
function allowOutbound() {
  const now = Date.now();
  while (hits.length && now - hits[0] > 60_000) hits.shift();
  if (hits.length >= MAX_OUTBOUND_PER_MIN) return false;
  hits.push(now);
  return true;
}

async function readCapped(res, limit = MAX_BYTES) {
  const reader = res.body?.getReader();
  if (!reader) return { text: '', bytes: 0 };
  const chunks = [];
  let bytes = 0;
  while (bytes < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    bytes += value.length;
  }
  await reader.cancel().catch(() => {});
  return { text: Buffer.concat(chunks).toString('utf8'), bytes };
}

async function probe(rawUrl) {
  const started = Date.now();
  const out = { url: rawUrl, reachable: false };
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ...out, error: 'invalid_url' };
  }
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    (u.port && u.port !== '443') ||
    !ALLOWED_HOSTS.has(u.hostname)
  ) {
    return { ...out, error: 'not_allowed' };
  }
  if (!allowOutbound()) return { ...out, error: 'rate_limited' };

  try {
    const res = await fetch(u, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'user-agent': 'relay-reachability-test/0.2', accept: '*/*' },
    });
    const { text, bytes } = await readCapped(res);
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
    if (res.status >= 400) {
      out.preview = text.replace(/\s+/g, ' ').replace(/\d/g, '#').slice(0, 160);
    }
  } catch (err) {
    out.error = err?.name === 'TimeoutError' ? 'timeout' : err?.cause?.code || err?.code || 'fetch_failed';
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

// ---------- receipt fetch ----------
async function fetchReceipt(no) {
  if (!allowOutbound()) return { error: 'rate_limited' };
  const started = Date.now();
  try {
    const res = await fetch(`https://${RECEIPT_HOST}/receipt/${encodeURIComponent(no)}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
      headers: { 'user-agent': 'relay-reachability-test/0.2', accept: 'text/html,*/*' },
    });
    const { text, bytes } = await readCapped(res, RECEIPT_MAX_BYTES);
    return { http_status: res.status, html: text, bytes, ms: Date.now() - started };
  } catch (err) {
    return {
      error: err?.name === 'TimeoutError' ? 'timeout' : err?.cause?.code || err?.code || 'fetch_failed',
      ms: Date.now() - started,
    };
  }
}

function sourceBlock(r) {
  return {
    host: RECEIPT_HOST,
    fetched_at: new Date().toISOString(),
    http_status: r.http_status ?? null,
    bytes: r.bytes ?? null,
    truncated: (r.bytes ?? 0) >= RECEIPT_MAX_BYTES,
    ms: r.ms ?? null,
    shape_fingerprint: r.html ? shapeFingerprint(r.html) : null,
    adapter_version: 'telebirr-html@0.1-experimental',
  };
}

async function handleVerify(body) {
  const no = normaliseReceiptNo(body.receipt);
  if (!no) return [400, { error: 'invalid_receipt' }];

  const amount = Number(String(body.amount ?? '').replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return [400, { error: 'invalid_amount' }];

  const receiver = typeof body.receiver === 'string' ? body.receiver.trim().slice(0, 120) : '';
  const account = typeof body.account === 'string' ? body.account.trim().slice(0, 40) : '';
  if (!receiver && !account) {
    return [400, { error: 'expectation_incomplete', hint: 'Give the expected receiver name and/or account.' }];
  }
  const tolerance = Math.max(0, Number(body.tolerance) || 0);
  const expect = {
    amount_santim: Math.round(amount * 100),
    tolerance_santim: Math.round(tolerance * 100),
    receiver,
    account,
  };
  const claim = body.claim === true;

  const base = {
    id: 'ver_' + randomBytes(5).toString('hex'),
    checked_at: new Date().toISOString(),
    dry_run: !claim,
    trust_tier: 'B',
    provider_maturity: 'experimental',
    expectation: {
      amount_santim: expect.amount_santim,
      tolerance_santim: expect.tolerance_santim,
      receiver_provided: Boolean(receiver),
      account_provided: Boolean(account),
    },
  };

  const r = await fetchReceipt(no);
  if (r.error) {
    return [502, { ...base, status: 'failed', verdict: null, reason_codes: ['provider.unreachable:' + r.error], source: sourceBlock(r) }];
  }
  if (r.http_status === 404 || r.http_status === 410) {
    return [
      200,
      {
        ...base,
        status: 'completed',
        verdict: 'not_confirmed',
        reason_codes: ['receipt.not_found'],
        claimed: false,
        checks: [{ name: 'receipt_exists', result: 'failed', reason: 'receipt.not_found' }],
        source: sourceBlock(r),
      },
    ];
  }
  if (r.http_status !== 200) {
    return [502, { ...base, status: 'failed', verdict: null, reason_codes: ['provider.http_' + r.http_status], source: sourceBlock(r) }];
  }

  const { checks, receipt, parse } = evaluateReceipt(r.html, no, expect);

  const key = createHash('sha256').update(no.toUpperCase()).digest('hex');
  if (checks[0].result !== 'passed') {
    checks.splice(checks.length - 2, 0, { name: 'unique_claim', result: 'not_evaluated', reason: 'skipped' });
  } else if (claims.has(key)) {
    checks.splice(checks.length - 2, 0, { name: 'unique_claim', result: 'failed', reason: 'expect.already_claimed' });
  } else {
    checks.splice(checks.length - 2, 0, { name: 'unique_claim', result: 'passed' });
  }

  const { verdict, reason_codes } = finalise(checks);
  let claimed = false;
  if (claim && verdict === 'confirmed') {
    claims.set(key, new Date().toISOString());
    claimed = true;
  }

  return [200, { ...base, status: 'completed', verdict, reason_codes, claimed, checks, receipt, parse, source: sourceBlock(r) }];
}

async function handleInspect(body) {
  const no = normaliseReceiptNo(body.receipt);
  if (!no) return [400, { error: 'invalid_receipt' }];
  const r = await fetchReceipt(no);
  if (r.error) return [502, { status: 'failed', reason_codes: ['provider.unreachable:' + r.error] }];
  if (r.http_status !== 200) return [200, { status: 'completed', source: sourceBlock(r), tokens_masked: [] }];
  const tokens = htmlToTokens(r.html);
  return [
    200,
    {
      status: 'completed',
      source: sourceBlock(r),
      token_count: tokens.length,
      parsed_keys: Object.keys(parseTokens(tokens)),
      tokens_masked: maskTokensForInspect(tokens),
    },
  ];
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

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relay test</title>
<style>
body{font-family:system-ui,sans-serif;margin:16px;max-width:720px}
input,button{font-size:16px;padding:10px;margin:4px 0;width:100%;box-sizing:border-box}
input[type=checkbox]{width:auto;margin-right:8px}
label{display:block;margin:8px 0}
pre{background:#f2f2f2;padding:10px;overflow-x:auto;white-space:pre-wrap;word-break:break-word}
@media (prefers-color-scheme: dark){body{background:#111;color:#eee}pre{background:#222}input{background:#222;color:#eee}}
</style></head><body>
<h2>Relay test</h2>
<input id="token" type="password" placeholder="Test token" autocomplete="off">
<button id="run">Check all provider hosts</button>
<input id="url" type="url" placeholder="One URL on an allowed host">
<button id="one">Check one URL</button>
<h3>Verify a Telebirr receipt</h3>
<input id="rno" placeholder="Receipt number or link" autocomplete="off">
<input id="amt" inputmode="decimal" placeholder="Expected amount (birr)">
<input id="rcv" placeholder="Expected receiver name" autocomplete="off">
<input id="acc" inputmode="numeric" placeholder="Expected receiver phone or account (optional)" autocomplete="off">
<label><input id="claim" type="checkbox">Claim receipt if confirmed (blocks reuse)</label>
<button id="verify">Verify</button>
<button id="inspect">Inspect layout (values masked)</button>
<button id="reset">Reset claims</button>
<button id="copy">Copy output</button>
<pre id="out">Results appear here.</pre>
<script>
var out = document.getElementById('out');
var tokenEl = document.getElementById('token');
function el(id) { return document.getElementById(id); }
async function call(path, method, body) {
  out.textContent = 'Running...';
  try {
    var opts = { method: method, headers: { 'x-test-token': tokenEl.value } };
    if (body) {
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    var r = await fetch(path, opts);
    out.textContent = JSON.stringify(await r.json(), null, 2);
  } catch (e) {
    out.textContent = 'Request failed: ' + e.message;
  }
}
function receiptBody() {
  return { receipt: el('rno').value, amount: el('amt').value, receiver: el('rcv').value, account: el('acc').value, claim: el('claim').checked };
}
el('run').onclick = function () { call('/run', 'GET'); };
el('one').onclick = function () { call('/fetch?url=' + encodeURIComponent(el('url').value), 'GET'); };
el('verify').onclick = function () { call('/verify', 'POST', receiptBody()); };
el('inspect').onclick = function () { call('/inspect', 'POST', { receipt: el('rno').value }); };
el('reset').onclick = function () { call('/reset', 'POST', {}); };
el('copy').onclick = function () {
  navigator.clipboard.writeText(out.textContent).then(function () { el('copy').textContent = 'Copied'; });
};
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /health') return send(res, 200, { ok: true });
    if (route === 'GET /') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      return res.end(PAGE);
    }

    // Everything below needs the token. If TEST_TOKEN is unset, nothing runs.
    const supplied = req.headers['x-test-token'];
    if (!TOKEN || typeof supplied !== 'string' || !safeEqual(supplied, TOKEN)) {
      return send(res, 401, { error: 'unauthorized' });
    }

    switch (route) {
      case 'GET /run': {
        const [ip, results] = await Promise.all([
          egressIp(),
          Promise.all(Object.entries(TARGETS).map(async ([name, u]) => ({ name, ...(await probe(u)) }))),
        ]);
        return send(res, 200, { checked_at: new Date().toISOString(), egress_ip: ip, results });
      }
      case 'GET /fetch': {
        const target = url.searchParams.get('url') || '';
        return send(res, 200, { checked_at: new Date().toISOString(), result: await probe(target) });
      }
      case 'POST /verify': {
        const [status, payload] = await handleVerify(await readJson(req));
        return send(res, status, payload);
      }
      case 'POST /inspect': {
        const [status, payload] = await handleInspect(await readJson(req));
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

server.listen(PORT, '0.0.0.0', () => {
  console.log(`relay test listening on ${PORT}` + (TOKEN ? '' : ' (TEST_TOKEN not set: all checks disabled)'));
});
