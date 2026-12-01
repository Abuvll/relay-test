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
  extractReceipt,
  checkExpectations,
  finalise,
  parseAmountSantim,
  matchName,
  matchAccount,
} from './receipt.js';

const NO = 'TESTRCPT01';
const expect = (over = {}) => ({ amount_santim: 10000, tolerance_santim: 0, receiver: 'Almaz Tadesse', account: '', ...over });
const run = (html, ex = expect()) => {
  const x = extractReceipt(html, NO);
  return { x, f: finalise(checkExpectations(x, ex)) };
};

// Layout A: label cell, then value cell. Bilingual labels.
const pairs = (o = {}) => `<html><body><table>
<tr><td>የከፋይ ስም/Payer Name</td><td>Test Payer</td></tr>
<tr><td>Payer telebirr no.</td><td>2519****11</td></tr>
<tr><td>Payer account type</td><td>Personal</td></tr>
<tr><td>Credited Party name</td><td>${o.name ?? 'ALMAZ TADESSE'}</td></tr>
<tr><td>Credited party account no</td><td>2519****21</td></tr>
<tr><td>transaction status</td><td>${o.status ?? 'Completed'}</td></tr>
<tr><td>Receipt No.</td><td>${o.no ?? NO}</td></tr>
<tr><td>Payment date</td><td>11-09-2025 14:03:12</td></tr>
<tr><td>Settled Amount</td><td>${o.amount ?? '100.00 Birr'}</td></tr>
<tr><td>Service fee</td><td>1.00 Birr</td></tr>
<tr><td>Total Paid Amount</td><td>101.00 Birr</td></tr>
</table></body></html>`;

// Layout B: header row of labels, then a row of values, plus inline labels.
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

test('layout A: every detail is extracted in full, unmasked', () => {
  const { x } = run(pairs());
  assert.equal(x.receipt_found, true);
  assert.equal(x.parse.fields_missing.length, 0);
  assert.equal(x.receipt.reference, NO);
  assert.equal(x.receipt.status.state, 'completed');
  assert.equal(x.receipt.payer.name, 'Test Payer');
  assert.equal(x.receipt.payer.telebirr_no, '2519****11');
  assert.equal(x.receipt.payer.account_type, 'Personal');
  assert.equal(x.receipt.receiver.name, 'ALMAZ TADESSE');
  assert.equal(x.receipt.receiver.account_no, '2519****21');
  assert.equal(x.receipt.money.settled_amount, 10000);
  assert.equal(x.receipt.money.service_fee, 100);
  assert.equal(x.receipt.money.total_paid, 10100);
  assert.equal(x.receipt.occurred_at_raw, '11-09-2025 14:03:12');
});

test('layout B: header row, value row and inline labels', () => {
  const { x } = run(headers);
  assert.equal(x.receipt.reference, NO);
  assert.equal(x.receipt.money.settled_amount, 110050);
  assert.equal(x.receipt.money.total_paid, 110050);
  assert.equal(x.receipt.receiver.name, 'ALMAZ TADESSE');
  assert.equal(x.receipt.status.state, 'completed');
});

test('alternative receiver wording is understood', () => {
  const html = '<table><tr><td>Receiver Name</td><td>ALMAZ T</td></tr><tr><td>Receipt No.</td><td>TESTRCPT01</td></tr></table>';
  assert.equal(extractReceipt(html, NO).receipt.receiver.name, 'ALMAZ T');
});

test('raw tokens are returned in page order', () => {
  const { x } = run(pairs());
  assert.equal(x.tokens[1], 'Test Payer');
  assert.ok(x.tokens.includes('ALMAZ TADESSE'));
});

test('a 200 page for an unknown number is not found and says unreadable', () => {
  const { x } = run(unknown);
  assert.equal(x.receipt_found, false);
  assert.deepEqual(x.reason_codes, ['receipt.unreadable']);
});

test('a receipt for a different number is rejected', () => {
  const { x } = run(pairs({ no: 'OTHERNUM99' }));
  assert.equal(x.receipt_found, false);
  assert.deepEqual(x.reason_codes, ['receipt.reference_mismatch']);
});

test('optional expectations: confirmed', () => {
  assert.equal(run(pairs()).f.verdict, 'confirmed');
});

test('optional expectations: wrong amount, status, receiver', () => {
  assert.deepEqual(run(pairs({ amount: '90.00 Birr' })).f.reason_codes, ['amount.mismatch']);
  assert.deepEqual(run(pairs({ status: 'Failed' })).f.reason_codes, ['status.not_completed']);
  assert.deepEqual(run(pairs({ name: 'SOMEONE ELSE' })).f.reason_codes, ['receiver.mismatch']);
});

test('optional expectations: tolerance', () => {
  assert.equal(run(pairs({ amount: '99.50 Birr' }), expect({ tolerance_santim: 100 })).f.verdict, 'confirmed');
});

test('name and account matching', () => {
  assert.equal(matchName('Almaz Tadesse', 'Almaz T*****'), 'passed');
  assert.equal(matchName('Almaz Tadesse', 'Almaz'), 'review');
  assert.equal(matchName('Almaz', 'Almaz Tadesse'), 'review');
  assert.equal(matchName('Almaz Tadesse', 'Bekele Girma'), 'failed');
  assert.equal(matchAccount('0911234521', '2519****21'), 'review');
  assert.equal(matchAccount('0911234521', '2519****99'), 'failed');
  assert.equal(matchAccount('0911234521', '251911234521'), 'passed');
});

test('amount parsing', () => {
  assert.equal(parseAmountSantim('1,234.56 Birr'), 123456);
  assert.equal(parseAmountSantim('50 Birr'), 5000);
  assert.equal(parseAmountSantim('ETB 0.87'), 87);
  assert.equal(parseAmountSantim('n/a'), null);
});

test('parser survives empty and odd input', () => {
  assert.deepEqual(parseTokens([]), {});
  assert.deepEqual(parseTokens(htmlToTokens('')), {});
  assert.doesNotThrow(() => extractReceipt('<<<>>>&#99999999999;&bogus;', NO));
});
