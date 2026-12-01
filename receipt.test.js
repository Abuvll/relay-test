// Run with: npm test
// SYNTHETIC fixtures: invented names and numbers, and layouts guessed from the field
// names that open-source Telebirr parsers use. They are NOT copies of the real page.
// Passing here proves the logic works, not that it matches Telebirr's actual HTML.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normaliseReceiptNo,
  htmlToTokens,
  parseTokens,
  maskTokensForInspect,
  evaluateReceipt,
  finalise,
  parseAmountSantim,
  matchName,
  matchAccount,
} from './receipt.js';

const NO = 'TESTRCPT01';
const expect = (over = {}) => ({
  amount_santim: 10000,
  tolerance_santim: 0,
  receiver: 'Almaz Tadesse',
  account: '',
  ...over,
});

// Layout A: label cell, then value cell. Bilingual labels.
const pairs = (o = {}) => `<html><body><table>
<tr><td>የከፋይ ስም/Payer Name</td><td>Test Payer</td></tr>
<tr><td>Payer telebirr no.</td><td>2519****11</td></tr>
<tr><td>Credited Party name</td><td>${o.name ?? 'ALMAZ TADESSE'}</td></tr>
<tr><td>Credited party account no</td><td>2519****21</td></tr>
<tr><td>transaction status</td><td>${o.status ?? 'Completed'}</td></tr>
<tr><td>Receipt No.</td><td>${o.no ?? NO}</td></tr>
<tr><td>Payment date</td><td>11-09-2025 14:03:12</td></tr>
<tr><td>Settled Amount</td><td>${o.amount ?? '100.00 Birr'}</td></tr>
<tr><td>Total Paid Amount</td><td>100.00 Birr</td></tr>
</table></body></html>`;

// Layout B: header row of labels, then a row of values.
const headers = `<html><body><table>
<tr><td>Invoice No.</td><td>Payment date</td><td>Settled Amount</td></tr>
<tr><td>${NO}</td><td>11-09-2025 14:03:12</td><td>1,100.50 Birr</td></tr>
<tr><td>Service fee</td><td>Service fee VAT</td><td>Total Paid Amount</td></tr>
<tr><td>0.00 Birr</td><td>0.00 Birr</td><td>1,100.50 Birr</td></tr>
</table>
<p>Credited Party name: ALMAZ TADESSE</p><p>Transaction status: Completed</p>
</body></html>`;

// What a provider might return for a number it does not know: a normal-looking 200 page.
const unknown = '<html><body><h1>Receipt not found</h1><p>Please check the number.</p></body></html>';

test('receipt number and link handling', () => {
  assert.equal(normaliseReceiptNo('TESTRCPT01'), 'TESTRCPT01');
  assert.equal(normaliseReceiptNo('https://transactioninfo.ethiotelecom.et/receipt/TESTRCPT01'), 'TESTRCPT01');
  assert.equal(normaliseReceiptNo('https://evil.example/receipt/TESTRCPT01'), null);
  assert.equal(normaliseReceiptNo('http://transactioninfo.ethiotelecom.et/receipt/TESTRCPT01'), null);
  assert.equal(normaliseReceiptNo('../etc/passwd'), null);
  assert.equal(normaliseReceiptNo('abc'), null);
  assert.equal(normaliseReceiptNo(''), null);
});

test('layout A (label, value pairs) is confirmed', () => {
  const r = evaluateReceipt(pairs(), NO, expect());
  assert.equal(r.parse.fields_missing.length, 0);
  assert.equal(r.checks.find((c) => c.name === 'amount_match').result, 'passed');
  assert.equal(finalise(r.checks).verdict, 'confirmed');
  assert.equal(r.receipt.money.settled_amount, 10000);
  assert.equal(r.receipt.receiver.name_masked, 'A*** T***');
});

test('layout B (header row, value row, inline labels) is parsed', () => {
  const r = evaluateReceipt(headers, NO, expect({ amount_santim: 110050 }));
  assert.equal(finalise(r.checks).verdict, 'confirmed');
  assert.equal(r.receipt.money.total_paid, 110050);
});

test('wrong amount is not confirmed', () => {
  const r = evaluateReceipt(pairs({ amount: '90.00 Birr' }), NO, expect());
  assert.equal(finalise(r.checks).verdict, 'not_confirmed');
  assert.deepEqual(finalise(r.checks).reason_codes, ['amount.mismatch']);
});

test('amount tolerance is respected', () => {
  const r = evaluateReceipt(pairs({ amount: '99.50 Birr' }), NO, expect({ tolerance_santim: 100 }));
  assert.equal(finalise(r.checks).verdict, 'confirmed');
});

test('non-completed status is not confirmed', () => {
  const r = evaluateReceipt(pairs({ status: 'Failed' }), NO, expect());
  assert.deepEqual(finalise(r.checks).reason_codes, ['status.not_completed']);
});

test('wrong receiver is not confirmed', () => {
  const r = evaluateReceipt(pairs({ name: 'SOMEONE ELSE' }), NO, expect());
  assert.deepEqual(finalise(r.checks).reason_codes, ['receiver.mismatch']);
});

test('masked receiver name matches by prefix', () => {
  assert.equal(matchName('Almaz Tadesse', 'Almaz T*****'), 'passed');
  assert.equal(matchName('Almaz Tadesse', 'Almaz'), 'review');
  assert.equal(matchName('Almaz', 'Almaz Tadesse'), 'review');
  assert.equal(matchName('Almaz Tadesse', 'Bekele Girma'), 'failed');
});

test('account tail matching', () => {
  assert.equal(matchAccount('0911234521', '2519****21'), 'review');
  assert.equal(matchAccount('0911234521', '2519****99'), 'failed');
  assert.equal(matchAccount('0911234521', '251911234521'), 'passed');
});

test('a 200 page for an unknown number is not confirmed and says unreadable', () => {
  const r = evaluateReceipt(unknown, NO, expect());
  const f = finalise(r.checks);
  assert.equal(f.verdict, 'not_confirmed');
  assert.deepEqual(f.reason_codes, ['receipt.unreadable']);
});

test('a receipt for a different number is rejected', () => {
  const r = evaluateReceipt(pairs({ no: 'OTHERNUM99' }), NO, expect());
  assert.deepEqual(finalise(r.checks).reason_codes, ['receipt.reference_mismatch']);
});

test('inspect output keeps labels and hides every value', () => {
  const masked = maskTokensForInspect(htmlToTokens(pairs())).join('\n');
  assert.match(masked, /Credited Party name/);
  assert.match(masked, /Completed/);
  for (const secret of ['ALMAZ', 'TADESSE', 'Test Payer', '2519', TESTSAFE(), '11-09-2025']) {
    assert.ok(!masked.includes(secret), 'leaked: ' + secret);
  }
  assert.ok(!/\d/.test(masked.replace(/#/g, '')), 'digits leaked');
});
function TESTSAFE() {
  return 'TESTRCPT01';
}

test('inline "Label: value" is masked too', () => {
  const masked = maskTokensForInspect(htmlToTokens('<p>Credited Party name: ALMAZ TADESSE</p>')).join('\n');
  assert.ok(!masked.includes('ALMAZ'));
  assert.match(masked, /Credited Party name:/);
});

test('amount parsing', () => {
  assert.equal(parseAmountSantim('1,234.56 Birr'), 123456);
  assert.equal(parseAmountSantim('50 Birr'), 5000);
  assert.equal(parseAmountSantim('ETB 0.87'), 87);
  assert.equal(parseAmountSantim('n/a'), null);
});

test('parseTokens survives empty and odd input', () => {
  assert.deepEqual(parseTokens([]), {});
  assert.deepEqual(parseTokens(htmlToTokens('')), {});
  assert.doesNotThrow(() => parseTokens(htmlToTokens('<<<>>>&#99999999999;&bogus;')));
});
