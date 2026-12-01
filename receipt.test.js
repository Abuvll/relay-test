// Run with: npm test
// Fixtures use invented names and numbers. 'realistic' reproduces the real Telebirr page's
// label text and ORDER (including the payer tax lines that have no value), taken from a
// real run on 1 December 2026. The other two layouts are guesses kept as extra coverage.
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
  parseReceiptDate,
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

// The real page's token sequence, one element per token, with invented values.
// Note the three payer tax labels that have no value cell at all.
const realisticTokens = (o = {}) => [
  'telebirr receipt', 'Ethio telecom Share Company',
  'TIN No.', '0000000000', 'VAT Reg. No.', '000000', 'VAT Reg. Date', '01/01/2003',
  'P.O.Box', '1047 Addis Ababa, Ethiopia', 'Tel .', '251(0) 115 505 678',
  'የቴሌብር ክፍያ መረጃ/telebirr Transaction information',
  'የከፋይ ስም/Payer Name', 'Test Payer One',
  'የከፋይ ቴሌብር ቁ./Payer telebirr no.', '2519****1111',
  'የከፋይ አካውንት አይነት/Payer account type', 'Individual Customer',
  'የከፋይ ቲን ቁ./ Payer TIN No',
  'የከፋይ ተ.እ.ታ.ቁ./VAT Reg. No',
  'የከፋይ ተ.እ.ታ.ቁ. ምዝገባ ቀን/VAT Reg. Date',
  'የገንዘብ ተቀባይ ስም/Credited Party name', o.name ?? 'TEST RECEIVER NAME',
  'የገንዘብ ተቀባይ ቴሌብር ቁ./Credited party account no', '2519****2222',
  'የክፍያው ሁኔታ/transaction status', o.status ?? 'Completed',
  'የክፍያ ዝርዝር/ Invoice details',
  'የክፍያ ቁጥር/Invoice No.', 'የክፍያ ቀን/Payment date', 'የተከፈለው መጠን/Settled Amount',
  o.no ?? NO, o.date ?? '27-01-2026 13:13:44', o.amount ?? '48 Birr',
  'የማህተም ክፍያ/Stamp Duty', '0.0 Birr',
  'ቅናሽ/Discount Amount', '0.0 Birr',
  'የአገልግሎት ክፍያ/Service fee', '0.87 Birr',
  'የአገልግሎት ክፍያ ተ.እ.ታ/Service fee VAT', '0.13 Birr',
  'ጠቅላላ የተከፈለ/Total Paid Amount', o.total ?? '49 Birr',
  'የገንዘቡ ልክ በፊደል/Total Amount in word', 'forty-nine birr and zero cent',
  'የክፍያ ዘዴ/Payment Mode', 'telebirr',
  'የክፍያ ምክንያት/Payment Reason', 'Send Money to Registered Customer',
  'የክፍያ መንገድ/Payment channel', 'API/App',
  'የደንበኛ መልዕክት/Customer Note', 'Scan the QR using telebirr SuperApp to verify the payment',
  'ቴሌብርን ስለተጠቀሙ እናመሰግናለን/ Thank you for using telebirr', 'Download PDF',
];
const realistic = (o) => '<html><body>' + realisticTokens(o).map((t) => `<div>${t}</div>`).join('\n') + '</body></html>';

test('realistic page: receiver name survives the empty payer tax cells', () => {
  const x = extractReceipt(realistic(), NO);
  assert.equal(x.receipt.receiver.name, 'TEST RECEIVER NAME');
  assert.equal(x.receipt.receiver.account_no, '2519****2222');
  assert.equal(x.receipt.payer.name, 'Test Payer One');
  assert.equal(x.receipt.payer.account_type, 'Individual Customer');
  assert.equal(x.receipt.payer.tin_no, null);
  assert.equal(x.receipt.payer.vat_reg_no, null);
  assert.equal(x.receipt.payer.vat_reg_date, null);
  assert.deepEqual(x.parse.fields_missing, []);
});

test('realistic page: issuer lines are kept apart from payer lines', () => {
  const x = extractReceipt(realistic(), NO);
  assert.equal(x.receipt.issuer.tin_no, '0000000000');
  assert.equal(x.receipt.issuer.vat_reg_no, '000000');
  assert.equal(x.receipt.issuer.vat_reg_date, '01/01/2003');
  assert.equal(x.fields_raw.other, undefined);
});

test('realistic page: invoice header row maps to the value row', () => {
  const x = extractReceipt(realistic(), NO);
  assert.equal(x.receipt.reference, NO);
  assert.equal(x.receipt.occurred_at_raw, '27-01-2026 13:13:44');
  assert.equal(x.receipt.occurred_at, '2026-01-27T13:13:44+03:00');
  assert.equal(x.receipt.money.settled_amount, 4800);
  assert.equal(x.receipt.money.service_fee, 87);
  assert.equal(x.receipt.money.service_fee_vat, 13);
  assert.equal(x.receipt.money.stamp_duty, 0);
  assert.equal(x.receipt.money.discount_amount, 0);
  assert.equal(x.receipt.money.total_paid, 4900);
  assert.equal(x.receipt.money.amount_in_words, 'forty-nine birr and zero cent');
  assert.equal(x.receipt.payment.reason, 'Send Money to Registered Customer');
  assert.equal(x.receipt.payment.channel, 'API/App');
  assert.equal(x.receipt.payment.mode, 'telebirr');
});

test('totals check catches a misaligned or altered amount', () => {
  assert.equal(extractReceipt(realistic(), NO).parse.totals_consistent, true);
  assert.equal(extractReceipt(realistic({ total: '60 Birr' }), NO).parse.totals_consistent, false);
});

test('date: day-month-year, local time, invalid dates rejected', () => {
  assert.equal(parseReceiptDate('27-01-2026 13:13:44'), '2026-01-27T13:13:44+03:00');
  assert.equal(parseReceiptDate('03-11-2026 18:20:33'), '2026-11-03T18:20:33+03:00');
  assert.equal(parseReceiptDate('31-02-2026 10:00:00'), null);
  assert.equal(parseReceiptDate('13-13-2026 10:00:00'), null);
  assert.equal(parseReceiptDate('garbage'), null);
});

test('optional freshness check', () => {
  const x = extractReceipt(realistic(), NO);
  const at = Date.parse('2026-01-27T13:43:44+03:00'); // 30 minutes after the receipt
  const fresh = (max) => checkExpectations(x, expect({ amount_santim: 4800, receiver: 'Test Receiver', max_age_minutes: max }), at).find((c) => c.name === 'fresh');
  assert.equal(fresh(60).result, 'passed');
  assert.equal(fresh(10).result, 'failed');
  assert.equal(fresh(10).reason, 'receipt.too_old');
  assert.equal(fresh(undefined).result, 'not_evaluated');
});

test('a value that contains label words is not mistaken for a label', () => {
  // 'TEST RECEIVER NAME' (the realistic fixture's receiver) contains "receiver name".
  const html = '<div>Credited Party name</div><div>Girma Service Fee Receiver Name</div><div>Receipt No.</div><div>' + NO + '</div>';
  const x = extractReceipt(html, NO);
  assert.equal(x.receipt.receiver.name, 'Girma Service Fee Receiver Name');
  assert.equal(x.receipt.money.service_fee, null);
});
