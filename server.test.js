// Runs the real server with the provider hosts stubbed, to check the wiring end to end:
// plan -> fetch -> adapter -> envelope, the probe comparison, and claim-once.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.TEST_TOKEN = 'secret';
process.env.PORT = '38457';
const BASE = 'http://127.0.0.1:38457';
const realFetch = globalThis.fetch;

const BOA_ROW = {
  'Source Account Name': 'ABEBE KEBEDE', "Payer's Name": 'ABEBE KEBEDE', 'Source Account': '1****2345', "Receiver's Name": 'ALMAZ TADESSE',
  "Receiver's Account": '2****6789', 'Transferred Amount': 'ETB 2,500.00', 'Transaction Date': '2026-06-15', 'Transaction Reference': 'FT25SAMPLE06',
};
const EBIRR_HTML = `<table><tr><td>Reference</td><td>EB123456789</td></tr><tr><td>Sender</td><td>ABEBE KEBEDE</td></tr>
<tr><td>Receiver</td><td>ALMAZ TADESSE</td></tr><tr><td>Amount</td><td>ETB 300.00</td></tr><tr><td>Status</td><td>Completed</td></tr>
<tr><td>Date</td><td>2026-05-20 10:00:00</td></tr></table>`;
const json = (obj, status = 200, type = 'application/json') => new Response(JSON.stringify(obj), { status, headers: { 'content-type': type } });
const down = () => {
  const e = new TypeError('fetch failed');
  e.cause = { code: 'ECONNREFUSED' };
  throw e;
};

globalThis.fetch = async (input, init) => {
  const u = new URL(typeof input === 'string' ? input : input.href);
  if (u.hostname === '127.0.0.1') return realFetch(input, init);
  switch (u.hostname) {
    case 'api.ipify.org': return json({ ip: '196.188.0.9' });
    case 'cs.bankofabyssinia.com':
      return u.searchParams.get('id').startsWith('FT25SAMPLE06') ? json({ body: [BOA_ROW] }) : json({ body: [{ "Payer's Name": 'Invalid reference number' }] });
    case 'receipts.dashenbanksc.com': return json({ message: 'Transaction not found' }, 400);
    case 'mb.cbe.com.et': return json({ detail: 'Invalid or tampered legacy token' }, 500, 'application/problem+json');
    case 'm-pesabusiness.safaricom.et':
      return json({ responseCode: '0', responseDescription: 'ok', base64Data: Buffer.from('%PDF-1.4 synthetic').toString('base64') });
    case 'share.zemenbank.com':
      return new Response(Buffer.from('%PDF-1.4 synthetic'), { status: 200, headers: { 'content-type': 'application/pdf' } });
    case 'receipt.ebirr.com':
      return u.pathname.endsWith('/chekiprobe000000')
        ? new Response('<html><body>Not Found Page</body></html>', { status: 200, headers: { 'content-type': 'text/html' } })
        : new Response(EBIRR_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
    default: return down();
  }
};

let server;
before(async () => {
  ({ server } = await import('./server.js'));
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
});
after(() => server.close());

const api = async (path, body) => {
  const r = await realFetch(BASE + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-test-token': 'secret', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
};

test('the page loads, embeds the provider list safely, and a script tag cannot be closed from the data', async () => {
  const html = await (await realFetch(BASE + '/')).text();
  assert.match(html, /var PROVIDERS=\[/);
  assert.equal((html.match(/<\/script>/g) || []).length, 1);
});

test('everything but the page and /health needs the token', async () => {
  const r = await realFetch(BASE + '/providers');
  assert.equal(r.status, 401);
});

test('/check: a found receipt, an unknown one, a down provider, and a refused input', async () => {
  const found = await api('/check', { provider: 'boa', receipt: 'FT25SAMPLE06', account: '12345' });
  assert.equal(found.status, 200);
  assert.equal(found.body.outcome, 'receipt_found');
  assert.equal(found.body.receipt_found, true);
  assert.equal(found.body.receipt.money.settled_amount, 250000);
  assert.equal(found.body.source.host, 'cs.bankofabyssinia.com');
  assert.equal(found.body.source.http_status, 200);
  assert.deepEqual(found.body.parse.fields_missing, []);

  const none = await api('/check', { provider: 'boa', receipt: 'FT00000CHEKI', account: '00000' });
  assert.equal(none.body.outcome, 'not_found');
  assert.equal(none.body.receipt_found, false);

  const gone = await api('/check', { provider: 'awash', receipt: '2KDL95XE81-4U0000' });
  assert.equal(gone.status, 502);
  assert.equal(gone.body.outcome, 'provider_unreachable');
  assert.deepEqual(gone.body.reason_codes, ['provider.unreachable:ECONNREFUSED']);

  const refusedInput = await api('/check', { provider: 'cbe', receipt: 'FT26SAMPLE01' });
  assert.equal(refusedInput.status, 400);
  assert.equal(refusedInput.body.error, 'wrong_identifier');
});

test('/check: a PDF provider without a PDF reader says so; include_pdf returns the bytes only when asked', async () => {
  const r = await api('/check', { provider: 'mpesa', receipt: 'SE12345678' });
  assert.equal(r.status, 200);
  assert.equal(r.body.outcome, 'pdf_received');
  assert.equal(r.body.receipt_found, null);
  assert.match(r.body.reason_codes[0], /^pdf\.text_unavailable:/);

  const plain = await api('/check', { provider: 'zemen', receipt: 'ABCDEFGHIJKLMNOPQRSTUVWX' });
  assert.equal(plain.body.source.pdf_base64, undefined);
  const withPdf = await api('/check', { provider: 'zemen', receipt: 'ABCDEFGHIJKLMNOPQRSTUVWX', include_pdf: true });
  assert.equal(Buffer.from(withPdf.body.source.pdf_base64, 'base64').toString(), '%PDF-1.4 synthetic');
});

test('/probe-all compares each provider with what Cheki recorded and reports the rest', async () => {
  const { status, body } = await api('/probe-all');
  assert.equal(status, 200);
  assert.equal(body.egress_ip, '196.188.0.9');
  const s = body.summary;
  for (const id of ['boa', 'dashen', 'cbe']) assert.ok(s.matches_expected.includes(id), `${id} matches`);
  assert.ok(s.recorded_only.includes('mpesa'));
  assert.ok(s.unreachable.includes('awash'));
  assert.ok(s.skipped.some((x) => x.startsWith('siinqee')));
  assert.ok(s.skipped.some((x) => x.startsWith('zamzam')));
  const boa = body.results.find((r) => r.provider === 'boa');
  assert.equal(boa.adapter_outcome, 'not_found');
});

test('/verify works for a provider that prints no status: the status check is "review", not a pass', async () => {
  const dry = await api('/verify', { provider: 'boa', receipt: 'FT25SAMPLE06', account: '12345', amount: '2500', receiver: 'ALMAZ TADESSE' });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.provider, 'boa');
  const review = dry.body.checks.find((c) => c.name === 'status_completed');
  assert.equal(review.result, 'review');
  assert.equal(review.reason, 'status.not_printed');
  assert.notEqual(dry.body.verdict, 'confirmed');
  assert.equal(dry.body.claimed, false);
});

test('/verify: a receipt that passes can be claimed once, and the second claim is refused', async () => {
  const ask = (claim) => api('/verify', { provider: 'ebirr', receipt: 'nib/AbC123xyz890', amount: '300', receiver: 'ALMAZ TADESSE', claim });
  const dry = await ask(false);
  assert.equal(dry.body.verdict, 'confirmed');
  assert.equal(dry.body.claimed, false);
  const first = await ask(true);
  assert.equal(first.body.verdict, 'confirmed');
  assert.equal(first.body.claimed, true);
  const second = await ask(true);
  assert.notEqual(second.body.verdict, 'confirmed');
  assert.ok(second.body.reason_codes.includes('expect.already_claimed'));
  assert.equal(second.body.claimed, false);
  assert.equal((await api('/reset', {})).body.cleared, 1);
});

test('/receipt still works for Telebirr and reports an unreachable host', async () => {
  const r = await api('/receipt', { receipt: 'DET0SAMPLE' });
  assert.equal(r.status, 502);
  assert.equal(r.body.provider, 'telebirr');
});

test('/providers lists every provider and /run lists every host', async () => {
  assert.equal((await api('/providers')).body.providers.length, 22);
  const run = await api('/run');
  assert.ok(run.body.results.length >= 20);
  assert.ok(!run.body.results.some((r) => r.url.includes('siinqee')));
});
