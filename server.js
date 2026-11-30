// Reachability test for an Ethiopian egress IP.
// Checks whether provider receipt hosts answer from this network.
// Not an open proxy: https only, fixed host allowlist, no redirects followed,
// token required, rate limited, and response bodies are never returned
// (only a masked 160-character preview of error pages).
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.PORT) || 3000;
const TOKEN = process.env.TEST_TOKEN || '';
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 64 * 1024;
const MAX_OUTBOUND_PER_MIN = 30;

// Host roots used for the quick check. Siinqee is deliberately excluded:
// its links allow only about five views in total, so never probe it.
const TARGETS = {
  telebirr: 'https://transactioninfo.ethiotelecom.et/',
  cbe_mb: 'https://mb.cbe.com.et/',
  cbe_receipt: 'https://mbreciept.cbe.com.et/',
  mpesa: 'https://m-pesabusiness.safaricom.et/',
  boa: 'https://cs.bankofabyssinia.com/',
  dashen: 'https://receipts.dashenbanksc.com/',
};
const ALLOWED_HOSTS = new Set(Object.values(TARGETS).map((u) => new URL(u).hostname));

const digest = (s) => createHash('sha256').update(s).digest();
const safeEqual = (a, b) => timingSafeEqual(digest(a), digest(b));

const hits = [];
function allowOutbound() {
  const now = Date.now();
  while (hits.length && now - hits[0] > 60_000) hits.shift();
  if (hits.length >= MAX_OUTBOUND_PER_MIN) return false;
  hits.push(now);
  return true;
}

async function readCapped(res) {
  const reader = res.body?.getReader();
  if (!reader) return { text: '', bytes: 0 };
  const chunks = [];
  let bytes = 0;
  while (bytes < MAX_BYTES) {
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
      headers: { 'user-agent': 'relay-reachability-test/0.1', accept: '*/*' },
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
    // Error pages sometimes say why (region, blocked, forbidden). Digits are
    // masked so a receipt page can never leak account or phone numbers.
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

function send(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj, null, 2));
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relay reachability test</title>
<style>
body{font-family:system-ui,sans-serif;margin:16px;max-width:720px}
input,button{font-size:16px;padding:10px;margin:4px 0;width:100%;box-sizing:border-box}
pre{background:#f2f2f2;padding:10px;overflow-x:auto;white-space:pre-wrap;word-break:break-word}
@media (prefers-color-scheme: dark){body{background:#111;color:#eee}pre{background:#222}input{background:#222;color:#eee}}
</style></head><body>
<h2>Relay reachability test</h2>
<input id="token" type="password" placeholder="Test token" autocomplete="off">
<button id="run">Check all provider hosts</button>
<input id="url" type="url" placeholder="One receipt URL on an allowed host">
<button id="one">Check one URL</button>
<pre id="out">Results appear here.</pre>
<script>
var out = document.getElementById('out');
var tokenEl = document.getElementById('token');
async function call(path) {
  out.textContent = 'Running...';
  try {
    var r = await fetch(path, { headers: { 'x-test-token': tokenEl.value } });
    out.textContent = JSON.stringify(await r.json(), null, 2);
  } catch (e) {
    out.textContent = 'Request failed: ' + e.message;
  }
}
document.getElementById('run').onclick = function () { call('/run'); };
document.getElementById('one').onclick = function () {
  call('/fetch?url=' + encodeURIComponent(document.getElementById('url').value));
};
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  try {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/health') return send(res, 200, { ok: true });
    if (url.pathname === '/') {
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

    if (url.pathname === '/run') {
      const [ip, results] = await Promise.all([
        egressIp(),
        Promise.all(Object.entries(TARGETS).map(async ([name, u]) => ({ name, ...(await probe(u)) }))),
      ]);
      return send(res, 200, { checked_at: new Date().toISOString(), egress_ip: ip, results });
    }

    if (url.pathname === '/fetch') {
      const target = url.searchParams.get('url') || '';
      return send(res, 200, { checked_at: new Date().toISOString(), result: await probe(target) });
    }

    return send(res, 404, { error: 'not_found' });
  } catch {
    return send(res, 500, { error: 'internal_error' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`relay reachability test listening on ${PORT}` + (TOKEN ? '' : ' (TEST_TOKEN not set: all checks disabled)'));
});
