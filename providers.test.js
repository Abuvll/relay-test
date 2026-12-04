import test from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWED_HOSTS, PROVIDERS, allRoots, isAllowedUrl, matchesExpectation, plan, publicProviders } from './providers.js';

const ENV = {};
const url = (id, input, env = ENV) => {
  const p = plan(id, input, env);
  assert.ok(p.ok, `${id}: ${p.error} ${p.hint ?? ''}`);
  return p.url;
};
const refused = (id, input, error, env = ENV) => {
  const p = plan(id, input, env);
  assert.equal(p.ok, false, `${id} should refuse ${JSON.stringify(input)}`);
  if (error) assert.equal(p.error, error);
};

test('every provider with a probe plans a request to an allowed host', () => {
  const env = { ENABLE_RESTRICTED: 'zamzam', ZAMZAM_BASIC_AUTH: 'user:pass' };
  for (const [id, p] of Object.entries(PROVIDERS)) {
    if (!p.probe) continue;
    const planned = plan(id, p.probe.input, env);
    assert.ok(planned.ok, `${id} probe input should plan: ${planned.error}`);
    assert.ok(isAllowedUrl(new URL(planned.url)), `${id} planned an allowed URL`);
  }
});

test('every root URL used by the host check is allowed, and Siinqee is not among them', () => {
  const roots = allRoots();
  assert.ok(roots.length >= 20);
  for (const r of roots) assert.ok(isAllowedUrl(new URL(r.url)), r.url);
  assert.ok(!roots.some((r) => r.provider === 'siinqee'));
  assert.equal(new Set(roots.map((r) => r.name)).size, roots.length, 'root names are unique');
});

test('the allowlist is exact: scheme, credentials, host and port', () => {
  assert.ok(isAllowedUrl(new URL('https://awashpay.awashbank.com:8225/-X')));
  assert.ok(!isAllowedUrl(new URL('https://awashpay.awashbank.com/-X'))); // wrong port
  assert.ok(!isAllowedUrl(new URL('http://cs.bankofabyssinia.com/'))); // not https
  assert.ok(!isAllowedUrl(new URL('https://user:pw@cs.bankofabyssinia.com/')));
  assert.ok(!isAllowedUrl(new URL('https://cs.bankofabyssinia.com.evil.example/')));
  assert.ok(!isAllowedUrl(new URL('https://transinfo.wegagenbanksc.com.et:8183/'))); // share page, not the API
  assert.ok(ALLOWED_HOSTS.has('apps.cbe.com.et:100'));
});

test('telebirr and cbe', () => {
  assert.equal(url('telebirr', { receipt: 'DET0SAMPLE' }), 'https://transactioninfo.ethiotelecom.et/receipt/DET0SAMPLE');
  assert.equal(url('cbe', { receipt: 'https://mbreciept.cbe.com.et/fHCxExampleRcpt01' }), 'https://mb.cbe.com.et/api/v1/transactions/public/transaction-detail/fHCxExampleRcpt01');
  const p = plan('cbe', { receipt: 'fHCxExampleRcpt01' }, { CBE_APP_ID: 'my-id' });
  assert.equal(p.headers['x-app-id'], 'my-id');
  assert.equal(p.headers.origin, 'https://mbreciept.cbe.com.et');
  refused('cbe', { receipt: 'FT26SAMPLE01' }, 'wrong_identifier');
  refused('cbe', { receipt: 'https://evil.example/fHCxExampleRcpt01' }, 'host_not_allowed');
  refused('cbe', { receipt: 'short' }, 'invalid_receipt');
});

test('cbe_legacy and boa join an identifier with account digits', () => {
  assert.equal(url('cbe_legacy', { receipt: 'ft26sample01', account: '1000000006171' }), 'https://apps.cbe.com.et:100/?id=FT26SAMPLE0100006171');
  refused('cbe_legacy', { receipt: 'FT26SAMPLE01', account: '123' }, 'account_required');
  assert.equal(url('boa', { receipt: 'ft25sample06', account: '00012345' }), 'https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/?id=FT25SAMPLE0612345');
  assert.equal(url('boa', { receipt: 'https://cs.bankofabyssinia.com/slip/?trx=FT25SAMPLE0612345' }), 'https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/?id=FT25SAMPLE0612345');
  refused('boa', { receipt: 'FT25SAMPLE06' }, 'account_required');
});

test('dashen, awash, zemen, wegagen take a link or an id, and only on their own host and port', () => {
  assert.equal(url('dashen', { receipt: 'https://receipts.dashenbanksc.com/receipt/b22wdti00sample1' }), 'https://receipts.dashenbanksc.com/receipt/B22WDTI00SAMPLE1');
  refused('dashen', { receipt: 'TOOSHORT' }, 'invalid_receipt');
  assert.equal(url('awash', { receipt: 'https://awashpay.awashbank.com:8225/-2KDL95XE81-4U0000' }), 'https://awashpay.awashbank.com:8225/-2KDL95XE81-4U0000');
  assert.equal(url('awash', { receipt: '2KDL95XE81-4U0000' }), 'https://awashpay.awashbank.com:8225/-2KDL95XE81-4U0000');
  refused('awash', { receipt: 'https://awashpay.awashbank.com/-2KDL95XE81-4U0000' }, 'invalid_link'); // no port
  assert.equal(url('zemen', { receipt: 'https://share.zemenbank.com/rt/ABCDEFGHIJKLMNOPQRSTUVWX/pdf' }), 'https://share.zemenbank.com/rt/ABCDEFGHIJKLMNOPQRSTUVWX/pdf');
  assert.equal(url('wegagen', { receipt: 'https://transinfo.wegagenbanksc.com.et:8183/?id=000samp26000000000000001' }), 'https://transinfo.wegagenbanksc.com.et:8011/sms_wega/txn/000SAMP26000000000000001');
  refused('wegagen', { receipt: '16CHARREFERENCE1' }, 'invalid_receipt'); // the printed reference is not the key
});

test('mpesa and cbebirr', () => {
  const p = plan('mpesa', { receipt: 'se12345678' });
  assert.equal(p.url, 'https://m-pesabusiness.safaricom.et/api/receipt/getReceipt?trxNo=SE12345678');
  assert.equal(p.headers.referer, 'https://m-pesabusiness.safaricom.et/');
  assert.equal(url('cbebirr', { receipt: 'dts41ab2c90', phone: '0911000000' }), 'https://cbepay1.cbe.com.et/aureceipt?TID=DTS41AB2C90&PH=251911000000');
  assert.equal(url('cbebirr', { receipt: 'https://cbepay1.cbe.com.et/aureceipt?TID=DTS41AB2C90&PH=251911000000' }), 'https://cbepay1.cbe.com.et/aureceipt?TID=DTS41AB2C90&PH=251911000000');
  refused('cbebirr', { receipt: 'DTS41AB2C90' }, 'phone_required');
  refused('cbebirr', { receipt: 'DTS41AB2C90', phone: '12345' }, 'phone_required');
});

test('siinqee will not run without an explicit confirmation, and makes exactly one attempt', () => {
  refused('siinqee', { receipt: 'SYN000a000000001' }, 'needs_confirmation');
  const p = plan('siinqee', { receipt: 'https://receipts.siinqeebank.com:871/generate/SYN000a000000001', confirm_limited_views: true });
  assert.ok(p.ok);
  assert.equal(p.single_attempt, true);
  assert.equal(p.url, 'https://receipts.siinqeebank.com:871/generate/SYN000a000000001');
  refused('siinqee', { receipt: 'syn000a000000001', confirm_limited_views: true }, 'invalid_receipt'); // case matters
});

test('ebirr: tenant links, bank/token, and the Ethiopia-only host', () => {
  assert.equal(url('ebirr', { receipt: 'https://receipt.ebirr.com/nib/AbC123xyz890' }), 'https://receipt.ebirr.com/nib/AbC123xyz890');
  assert.equal(url('ebirr', { receipt: 'KaafiMF/AbC123xyz890' }), 'https://receipt.ebirr.com/kaafimf/AbC123xyz890');
  refused('ebirr', { receipt: 'https://receipt.ebirr.com/unknownbank/AbC123xyz890' }, 'unknown_tenant');
  assert.equal(url('ebirr_local', { receipt: 'https://transactioninfo.ebirr.com/kaafimf-Ebirr/receipt/800000000001' }), 'https://transactioninfo.ebirr.com/kaafimf-Ebirr/receipt/800000000001');
  refused('ebirr_local', { receipt: 'https://transactioninfo.ebirr.com/nope-Ebirr/receipt/800000000001' }, 'unknown_tenant');
});

test('bunna reads the token from the link fragment', () => {
  const token = Buffer.alloc(32, 7).toString('base64');
  const p = plan('bunna', { receipt: `https://online.bunnabanksc.com/receipt/#/${encodeURIComponent(token)}` });
  assert.ok(p.ok);
  assert.equal(p.url, `https://online.bunnabanksc.com/st_backend/api/v1/advice?data=${encodeURIComponent(token)}`);
  assert.ok(plan('bunna', { receipt: token }).ok);
  refused('bunna', { receipt: 'https://online.bunnabanksc.com/receipt/' }, 'invalid_receipt');
  refused('bunna', { receipt: `https://evil.example/receipt/#/${token}` }, 'invalid_receipt');
});

test('zamzam is off by default, carries no credential of its own, and builds its header from the environment', () => {
  refused('zamzam', { receipt: '12345678' }, 'restricted_adapter_disabled');
  refused('zamzam', { receipt: '12345678' }, 'restricted_adapter_disabled', { ENABLE_RESTRICTED: 'boa' });
  const p = plan('zamzam', { receipt: '0012345678' }, { ENABLE_RESTRICTED: 'zamzam', ZAMZAM_BASIC_AUTH: 'user:pass' });
  assert.ok(p.ok);
  assert.equal(p.url, 'https://receipt-backend.zamzambank.com.et/api/v1/invoice/12345678');
  assert.equal(p.headers.authorization, 'Basic ' + Buffer.from('user:pass').toString('base64'));
  const src = JSON.stringify(publicProviders({}));
  assert.ok(!src.includes('Basic '));
});

test('discovery providers accept only a full https link on their own hosts', () => {
  assert.equal(url('berhan', { link: 'x', receipt: 'https://transactioninfo.berhanonline.et/receipt/abc?x=1#frag' }), 'https://transactioninfo.berhanonline.et/receipt/abc?x=1');
  refused('berhan', { receipt: 'https://transactioninfo.berhanonline.et.evil.example/x' }, 'host_not_allowed');
  refused('berhan', { receipt: 'http://transactioninfo.berhanonline.et/x' }, 'host_not_allowed');
  refused('berhan', { receipt: 'https://transactioninfo.berhanonline.et:8443/x' }, 'host_not_allowed');
  refused('berhan', { receipt: 'https://user:pw@transactioninfo.berhanonline.et/x' }, 'host_not_allowed');
  refused('berhan', { receipt: 'not a link' }, 'invalid_link');
  assert.equal(plan('berhan', { receipt: 'https://transactioninfo.berhanonline.et/x' }).binary, true);
});

test('browser_ua is opt-in', () => {
  assert.equal(plan('telebirr', { receipt: 'DET0SAMPLE' }).headers['user-agent'], undefined);
  assert.match(plan('telebirr', { receipt: 'DET0SAMPLE', browser_ua: true }).headers['user-agent'], /Mozilla/);
});

test('an unknown provider is refused', () => {
  refused('nope', {}, 'unknown_provider');
});

test('matchesExpectation: empty means "record it", otherwise every part must hold', () => {
  assert.equal(matchesExpectation({}, { status: 200 }), null);
  const e = { status: 500, contentType: 'json', bodyIncludes: ['tampered'] };
  assert.equal(matchesExpectation(e, { status: 500, content_type: 'application/problem+json', body: 'Invalid or tampered token' }), true);
  assert.equal(matchesExpectation(e, { status: 200, content_type: 'application/json', body: 'tampered' }), false);
  assert.equal(matchesExpectation(e, { status: 500, content_type: 'text/html', body: 'tampered' }), false);
  assert.equal(matchesExpectation({ bodyIs: 'null' }, { status: 200, body: ' null\n' }), true);
});

test('public provider data carries no secrets and flags restricted ones as disabled', () => {
  const list = publicProviders({});
  const z = list.find((p) => p.id === 'zamzam');
  assert.equal(z.enabled, false);
  assert.equal(z.probe, false);
  assert.ok(list.every((p) => p.id && p.name && Array.isArray(p.inputs) && p.inputs.length));
  assert.ok(!JSON.stringify(list).includes('x-app-id'));
});
