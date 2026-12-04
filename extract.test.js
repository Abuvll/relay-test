// Synthetic responses only: invented names and numbers, shaped like what Cheki recorded for each
// provider. A pass here means the port matches that shape. It does not mean the provider still
// answers this way: that is what the live probe and a real receipt are for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { interpret, parseCbeBirrText, parseMpesaText, sliceByLabels, wegagenMask } from './extract.js';
import { maskFirstLast4, parseDate, santim } from './common.js';
import { isPdf, rowsFromItems, extractPdf } from './pdf.js';

const cap = (status, body, contentType = 'text/html') => {
  const b = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return { http_status: status, content_type: contentType, body: b, bytes: b.length, text: isPdf(b) ? '' : b.toString('utf8') };
};
const withPdf = (text, rows = '') => ({ pdf: async () => ({ available: true, pages: 1, text, rows }) });
const FAKE_PDF = Buffer.from('%PDF-1.4 synthetic');

// ---------- dates and money ----------
test('dates: ISO with and without a time, AM/PM, and offsets', () => {
  assert.deepEqual(parseDate('2026-05-20T19:29:00'), { iso: '2026-05-20T19:29:00+03:00', precision: 'second', assumed_tz: 'EAT' });
  assert.equal(parseDate('2026-05-18 02:41:20 PM').iso, '2026-05-18T14:41:20+03:00');
  assert.equal(parseDate('2026-05-14 12:08:00 AM').iso, '2026-05-14T00:08:00+03:00');
  assert.equal(parseDate('2026-06-22').precision, 'date');
  const utc = parseDate('2026-07-06T21:00:00.000Z');
  assert.equal(utc.iso, '2026-07-06T21:00:00.000Z');
  assert.equal(utc.assumed_tz, null);
});

test('dates: month names, and slash dates only when the order is declared', () => {
  assert.equal(parseDate('Jun 11, 2026, 08:45:50 am').iso, '2026-06-11T08:45:50+03:00');
  assert.equal(parseDate('5/20/2026, 7:29:00 PM', 'mdy').iso, '2026-05-20T19:29:00+03:00');
  assert.equal(parseDate('22/10/2026', 'dmy').iso, '2026-10-22T00:00:00+03:00');
  assert.equal(parseDate('03/11/2026', undefined), null); // ambiguous: no guess
  assert.notEqual(parseDate('03/11/2026', 'dmy').iso, parseDate('03/11/2026', 'mdy').iso);
});

test('dates: impossible dates and junk are null', () => {
  assert.equal(parseDate('2026-02-30'), null);
  assert.equal(parseDate('31/04/2026', 'dmy'), null);
  assert.equal(parseDate('yesterday'), null);
  assert.equal(parseDate(''), null);
});

test('money: strings, numbers and placeholders', () => {
  assert.equal(santim('ETB 1,250.50'), 125050);
  assert.equal(santim(160), 16000);
  assert.equal(santim(0.87), 87);
  assert.equal(santim('-'), null);
  assert.equal(santim(null), null);
  assert.equal(maskFirstLast4('1000000006171'), '1********6171');
});

// ---------- CBE (JSON) ----------
const CBE_RECORD = {
  id: 'fHCxExampleRcpt01', debitAccountHolder: 'ABEBE KEBEDE', creditAccountHolder: 'ALMAZ TADESSE',
  debitAccountNo: '1****2345', creditAccountNo: '1****6789', amountCredited: 1000, amountDebited: 1000,
  creditCurrency: 'ETB', dateTimes: ['2026-05-20T19:29:00'], paymentDetails: ['Rent'], commissionAmount: 0.87, vatOnCommission: 0.13,
};

test('cbe: a record maps to the canonical receipt and keeps fee-looking fields', async () => {
  const r = await interpret('cbe', cap(200, JSON.stringify(CBE_RECORD), 'application/json'), { ref: 'fHCxExampleRcpt01' });
  assert.equal(r.outcome, 'receipt_found');
  assert.equal(r.receipt.money.settled_amount, 100000);
  assert.equal(r.receipt.payer.name, 'ABEBE KEBEDE');
  assert.equal(r.receipt.receiver.account_no, '1****6789');
  assert.equal(r.receipt.occurred_at, '2026-05-20T19:29:00+03:00');
  assert.equal(r.receipt.extras.commissionAmount, 87);
  assert.ok(r.parse.notes.includes('date_assumed_eat'));
  assert.deepEqual(r.parse.fields_missing, []);
});

test('cbe: unknown id (500 problem+json), rejected headers (400), blocked and down are told apart', async () => {
  assert.equal((await interpret('cbe', cap(500, '{"detail":"Invalid or tampered legacy token"}', 'application/problem+json'))).outcome, 'not_found');
  const h = await interpret('cbe', cap(400, '{"detail":"Missing Headers"}', 'application/json'));
  assert.equal(h.outcome, 'rejected');
  assert.deepEqual(h.reason_codes, ['provider.request_rejected']);
  assert.equal((await interpret('cbe', cap(403, 'denied'))).outcome, 'blocked');
  assert.equal((await interpret('cbe', cap(503, 'x'))).outcome, 'unavailable');
  assert.equal((await interpret('cbe', cap(500, 'some other failure'))).outcome, 'unavailable');
});

// ---------- BOA ----------
test('boa: found and unknown', async () => {
  const row = {
    'Source Account Name': 'ABEBE KEBEDE', "Payer's Name": 'ABEBE KEBEDE', 'Source Account': '1****2345', "Receiver's Name": 'ALMAZ TADESSE',
    "Receiver's Account": '2****6789', 'Transferred Amount': 'ETB 2,500.00', 'Transaction Date': '2026-06-15', 'Transaction Reference': 'FT25SAMPLE06',
    'Transaction Type': 'Transfer', 'Service Charge': '5.00', 'Total Amount including VAT': '2505.00', 'VAT (15%)': '375.00',
  };
  const r = await interpret('boa', cap(200, JSON.stringify({ body: [row] }), 'application/json'));
  assert.equal(r.outcome, 'receipt_found');
  assert.equal(r.receipt.money.settled_amount, 250000);
  assert.equal(r.receipt.occurred_at_precision, 'date');
  assert.equal(r.receipt.extras.vat_15, 37500); // not treated as VAT on the fee
  assert.equal(r.parse.totals_consistent, true);
  const none = await interpret('boa', cap(200, JSON.stringify({ body: [{ "Payer's Name": 'Invalid reference number' }] }), 'application/json'));
  assert.equal(none.outcome, 'not_found');
});

// ---------- Dashen ----------
const DASHEN_HTML = `<html><body><h1>Dashen Bank</h1>
<div>Sender Name:</div><div>ABEBE KEBEDE</div><div>Sender Account Number:</div><div>1010****0001</div>
<div>Transaction Channel:</div><div>Mobile</div><div>Service Type:</div><div>Own Dashen Transfer</div><div>Narrative:</div><div>Rent</div>
<div>Receiver Name:</div><div>ALMAZ TADESSE</div><div>Receiver Account Number:</div><div>0123456789012</div>
<div>Transaction Reference:</div><div>FT26SAMPLE001</div><div>Transaction Date:</div><div>Jun 11, 2026, 08:45:50 am</div>
<div>Transaction Amount</div><div>ETB 1,000.00</div><div>Service Charge</div><div>ETB 2.00</div><div>VAT (15%):</div><div>ETB 0.30</div><div>Total</div><div>ETB 1,002.30</div>
</body></html>`;

test('dashen: label slicing maps the page and the totals add up', async () => {
  const r = await interpret('dashen', cap(200, DASHEN_HTML));
  assert.equal(r.outcome, 'receipt_found');
  assert.equal(r.receipt.reference, 'FT26SAMPLE001');
  assert.equal(r.receipt.money.settled_amount, 100000);
  assert.equal(r.receipt.money.total_paid, 100230);
  assert.equal(r.receipt.occurred_at, '2026-06-11T08:45:50+03:00');
  assert.equal(r.receipt.payment.reason, 'Rent');
  assert.equal(r.parse.totals_consistent, true);
});

test('dashen: 400 is an unknown reference and a page without the bank name is unreadable', async () => {
  assert.equal((await interpret('dashen', cap(400, '{"message":"Transaction not found"}', 'application/json'))).outcome, 'not_found');
  assert.equal((await interpret('dashen', cap(200, '<html><body>maintenance</body></html>'))).outcome, 'unreadable');
});

test('sliceByLabels: first hit wins and a longer label is not split by a shorter one', () => {
  const v = sliceByLabels('Total Amount 5 Amount 7 Total Amount 9', ['Amount', 'Total Amount']);
  assert.equal(v['Total Amount'], '5');
  assert.equal(v.Amount, '7');
});

// ---------- Awash ----------
const row = (a, b) => `<tr><td>${a}</td><td>:</td><td>${b}</td></tr>`;
const AWASH_HTML = `<html><body><div>Awash Bank</div>
<h3>Customer Information</h3><table>${row('Customer Name', 'YARED BEKELE')}${row('Account No', '01425******7400/BANK')}${row('Branch', 'BOLE')}</table>
<h3>Transaction/Payment Information</h3><table>${row('Transaction Type', 'Send Money')}${row('Transaction ID', '9876543210')}
${row('Receiver Name', 'ALMAZ TADESSE')}${row('Receiver Account', '0912345678/WALLET')}${row('Amount', '1860 ETB')}${row('Charge', '5 ETB')}${row('VAT', '0.75 ETB')}
${row('Transaction Date', '2026-05-18 02:41:20 PM')}${row('Reason', 'Rent')}</table></body></html>`;

test('awash: customer and transaction sections are kept apart', async () => {
  const r = await interpret('awash', cap(200, AWASH_HTML));
  assert.equal(r.outcome, 'receipt_found');
  assert.equal(r.receipt.payer.name, 'YARED BEKELE');
  assert.equal(r.receipt.payer.account_no, '01425******7400/BANK');
  assert.equal(r.receipt.receiver.name, 'ALMAZ TADESSE');
  assert.equal(r.receipt.money.settled_amount, 186000);
  assert.equal(r.receipt.money.service_fee, 500);
  assert.equal(r.receipt.occurred_at, '2026-05-18T14:41:20+03:00');
  assert.equal(r.receipt.reference, '9876543210');
  assert.ok(r.parse.notes.includes('receiver_account_has_type_suffix'));
});

test('awash: "Receipt not found" and an empty shell are not receipts', async () => {
  assert.equal((await interpret('awash', cap(200, '<html><body><p>Receipt not found</p></body></html>'))).outcome, 'not_found');
  assert.equal((await interpret('awash', cap(200, '<html><body><p>Welcome</p></body></html>'))).outcome, 'unreadable');
});

// ---------- Siinqee ----------
const SIINQEE_HTML = `<html><body><h2>Siinqee Bank</h2><p>Transaction is successful!</p>
<div>Reference No</div><div>SYN000a000000001</div><div>Payer Account</div><div>1000****01</div><div>Payer Name</div><div>ABEBE KEBEDE</div>
<div>Transaction Date</div><div>22/10/2026</div><div>Currency</div><div>ETB</div><div>Transaction Description</div><div>Transfer</div>
<div>Receiver Account</div><div>2000****02</div><div>Receiver Name</div><div>ALMAZ TADESSE</div>
<div>Transferred Amount</div><div>1,000.00</div><div>Charge Amount</div><div>2.00</div><div>VAT Amount</div><div>0.30</div>
<div>Disaster Fund</div><div>-</div><div>Total Amount</div><div>1,002.30</div><div>Amount in Words</div><div>One thousand birr</div></body></html>`;

test('siinqee: parses, and only trusts a page with the success line and the same reference', async () => {
  const ok = await interpret('siinqee', cap(200, SIINQEE_HTML), { ref: 'SYN000a000000001' });
  assert.equal(ok.outcome, 'receipt_found');
  assert.equal(ok.receipt.money.settled_amount, 100000);
  assert.equal(ok.receipt.money.other_fees, null); // "-" is no value
  assert.equal(ok.receipt.occurred_at, '2026-10-22T00:00:00+03:00');
  assert.equal(ok.parse.totals_consistent, true);
  const other = await interpret('siinqee', cap(200, SIINQEE_HTML), { ref: 'SYN000a000000002' });
  assert.deepEqual(other.reason_codes, ['receipt.reference_mismatch']);
  const noLine = await interpret('siinqee', cap(200, SIINQEE_HTML.replace('Transaction is successful!', '')), { ref: 'SYN000a000000001' });
  assert.deepEqual(noLine.reason_codes, ['receipt.not_confirmed']);
  assert.equal((await interpret('siinqee', cap(502, 'Receipt Unavailable'))).outcome, 'unavailable');
});

// ---------- eBirr ----------
test('ebirr: label/value rows, and the "Not Found Page" answer', async () => {
  const html = `<table><tr><td>Reference</td><td>EB123456789</td></tr><tr><td>Sender</td><td>ABEBE KEBEDE</td></tr>
<tr><td>Receiver</td><td>ALMAZ TADESSE</td></tr><tr><td>Amount</td><td>ETB 300.00</td></tr><tr><td>Status</td><td>Completed</td></tr>
<tr><td>Date</td><td>2026-05-20 10:00:00</td></tr></table>`;
  const r = await interpret('ebirr', cap(200, html), { tenant: 'nib' });
  assert.equal(r.outcome, 'receipt_found');
  assert.equal(r.receipt.status.state, 'completed');
  assert.equal(r.receipt.extras.issuer, 'Nib International Bank');
  assert.equal((await interpret('ebirr', cap(200, '<html><body>Not Found Page</body></html>'))).outcome, 'not_found');
  assert.equal((await interpret('ebirr', cap(404, 'Cannot GET /nib/x'))).outcome, 'not_found');
});

// ---------- ZamZam ----------
test('zamzam: record maps and the account is masked; null body is unknown; 401 is a rejected credential', async () => {
  const rec = { id: 12345678, reference: 'ZZ0001', name: 'ABEBE KEBEDE', acc_NUM: '1234567890123', other_NAME: 'ALMAZ TADESSE', drcr: 'D', amount: 100, vat: 0, dt: '2026-05-20T10:00:00', currency: 'ETB', trn_DESCRIPTION: 'Transfer' };
  const r = await interpret('zamzam', cap(200, JSON.stringify(rec), 'application/json'), { ref: '12345678' });
  assert.equal(r.outcome, 'receipt_found');
  assert.equal(r.receipt.payer.account_no, '1********0123');
  assert.equal(r.fields_raw.acc_NUM, '1********0123');
  assert.ok(!JSON.stringify(r).includes('1234567890123'));
  assert.ok(r.parse.notes.includes('party_side_inferred'));
  assert.equal((await interpret('zamzam', cap(200, 'null', 'application/json'))).outcome, 'not_found');
  assert.equal((await interpret('zamzam', cap(401, 'no'))).outcome, 'rejected');
  assert.deepEqual((await interpret('zamzam', cap(200, JSON.stringify({ ...rec, id: 999 }), 'application/json'), { ref: '12345678' })).reason_codes, ['receipt.reference_mismatch']);
});

// ---------- Wegagen ----------
test('wegagen: record maps with its own display mask; not-found text; different record is a mismatch', async () => {
  const rec = {
    trnRefNo: '1234567890ABCDEF', txnAmount: 500, currency: 'ETB', trnDt: '2026-07-06T21:00:00.000Z', paymentMethod: 'Transfer',
    sender_name: 'ABEBE KEBEDE', receiver_name: 'ALMAZ TADESSE', sender_account: '1234567890123', receiver_account: '123456789012',
    charge: 2, vat: 0.3, narrative: 'Rent', accNo: '1234567890123', messageStatus: 'SENT',
  };
  const r = await interpret('wegagen', cap(200, JSON.stringify(rec), 'application/json'), { ref: '1234567890ABCDEF12345678' });
  assert.equal(r.outcome, 'receipt_found');
  assert.equal(r.receipt.payer.account_no, '1*****7890123');
  assert.equal(r.receipt.receiver.account_no, '1234*****12');
  assert.equal(r.receipt.status.state, 'unknown'); // messageStatus is SMS delivery, not the transaction
  assert.ok(!JSON.stringify(r).includes('1234567890123'));
  assert.equal((await interpret('wegagen', cap(200, 'Transaction not found in Daily or History'))).outcome, 'not_found');
  assert.deepEqual((await interpret('wegagen', cap(200, JSON.stringify(rec), 'application/json'), { ref: 'ZZZZZZZZZZZZZZZZZZZZZZZZ' })).reason_codes, ['receipt.reference_mismatch']);
});

test('wegagenMask follows the 13 / 12 / 10 / other rule', () => {
  assert.equal(wegagenMask('1234567890123'), '1*****7890123');
  assert.equal(wegagenMask('123456789012'), '1234*****12');
  assert.equal(wegagenMask('1234567890'), '12*****90');
  assert.equal(wegagenMask('12345'), '*****');
  assert.equal(wegagenMask(''), null);
});

// ---------- Bunna ----------
test('bunna: receipt maps; FAILURE is "not found" but flagged ambiguous', async () => {
  const body = { status: 'SUCCESS', receipt: { drAccountName: 'ABEBE KEBEDE', drAccount: '1234567890', crAccountName: 'ALMAZ TADESSE', crAccount: '2234567890', amount: '500.0', currency: 'ETB', tranId: 'FT26BUNNA001', tranDate: '2026-05-20 14:30:00', tranType: 'Transfer', serviceCharge: 0.0, vat: 0.0, totalAmount: 0.0 } };
  const r = await interpret('bunna', cap(200, JSON.stringify(body), 'application/json'));
  assert.equal(r.outcome, 'receipt_found');
  assert.equal(r.receipt.money.settled_amount, 50000);
  assert.equal(r.receipt.payer.account_no, '1*****7890');
  assert.ok(r.parse.notes.includes('account_masked_by_relay'));
  assert.equal(r.receipt.money.total_paid, null); // the zero total is not trusted
  assert.equal(r.receipt.extras.totalAmount, 0);
  const f = await interpret('bunna', cap(200, '{"status":"FAILURE"}', 'application/json'));
  assert.equal(f.outcome, 'not_found');
  assert.ok(f.parse.notes.includes('bunna_failure_is_ambiguous'));
});

// ---------- PDF providers (text injected: the PDF reader is optional) ----------
const MPESA_TEXT = `ደረሰኝ / PAYER NAME ABEBE KEBEDE PAYER PHONE NUMBER 251911000000 RECEIVER NAME ALMAZ TADESSE
TRANSACTION ID SE12345678 SERVICE FEE 1.00 + 15% VAT 0.15 DISCOUNT 0.00 TOTAL 101.15 TRANSACTION STATUS Completed
RECEIPT NO PAYMENT DATE SETTLED AMOUNT SE12345678 2026-05-20 10:00:00 100.00`;

test('mpesa: envelope with a PDF, parsed through injected text', async () => {
  const env = JSON.stringify({ responseCode: '0', responseDescription: 'ok', base64Data: FAKE_PDF.toString('base64') });
  const r = await interpret('mpesa', cap(200, env, 'application/json'), withPdf(MPESA_TEXT));
  assert.equal(r.outcome, 'receipt_found');
  assert.equal(r.receipt.reference, 'SE12345678');
  assert.equal(r.receipt.money.settled_amount, 10000);
  assert.equal(r.receipt.money.total_paid, 10115);
  assert.equal(r.receipt.status.state, 'completed');
  assert.equal(r.receipt.occurred_at, '2026-05-20T10:00:00+03:00');
  assert.equal(r.parse.totals_consistent, true);
});

test('mpesa: an error envelope is "no receipt"; a day-first date is only read when asked', async () => {
  const err = JSON.stringify({ responseCode: '1', responseDescription: 'Transaction not found' });
  assert.equal((await interpret('mpesa', cap(200, err, 'application/json'))).outcome, 'not_found');
  const { r, notes } = parseMpesaText(MPESA_TEXT.replace('2026-05-20 10:00:00', '20-05-2026 10:00:00'));
  assert.equal(r.occurred_at, '2026-05-20T10:00:00+03:00');
  assert.ok(notes.includes('date_order_assumed_dmy'));
});

const CBEBIRR_TEXT = `Debit Account 251911000000 - ABEBE KEBEDE
Credit Account 251922000000 - ALMAZ TADESSE
Receiver Name 251922000000 - ALMAZ TADESSE
Order ID 12345
Transaction Status Completed
Reference DTS41AB2C90
DTS41AB2C90 2026-05-20 10:00 100.00
Paid amount 100.00
Service charge 1.00
VAT 0.15
Total Paid Amount 101.15
Payment Reason Rent`;

test('cbebirr: rows map and the totals add up', async () => {
  const r = await interpret('cbebirr', cap(200, FAKE_PDF, 'application/pdf'), withPdf('', CBEBIRR_TEXT));
  assert.equal(r.outcome, 'receipt_found');
  assert.equal(r.receipt.payer.phone, '251911000000');
  assert.equal(r.receipt.receiver.name, 'ALMAZ TADESSE');
  assert.equal(r.receipt.money.settled_amount, 10000);
  assert.equal(r.receipt.occurred_at, '2026-05-20T10:00:00+03:00');
  assert.equal(r.receipt.extras.receipt_number, 'DTS41AB2C90');
  assert.equal(r.parse.totals_consistent, true);
  assert.equal(parseCbeBirrText(CBEBIRR_TEXT).r.status.state, 'completed');
});

test('cbebirr: an empty report shell means unknown or mismatched, never "fake"', async () => {
  const shell = '<html><body><div id="ReportViewer">Auto Receipt</div></body></html>';
  const r = await interpret('cbebirr', cap(200, shell));
  assert.equal(r.outcome, 'not_found');
  assert.deepEqual(r.reason_codes, ['receipt.not_found_or_mismatch']);
});

test('cbe_legacy and zemen: parsed from injected text; 404 is unknown', async () => {
  const cbeText = `Commercial Bank of Ethiopia
Payer Mr ABEBE KEBEDE
Account 1****2345
Receiver ALMAZ TADESSE
Account 1****6789
Reason / Type of service Rent
Transferred Amount 1,000.00 ETB
Payment Date & Time 5/20/2026, 7:29:00 PM
Reference No. (VAT Invoice No) FT26SAMPLE001`;
  const a = await interpret('cbe_legacy', cap(200, FAKE_PDF, 'application/pdf'), withPdf(cbeText));
  assert.equal(a.outcome, 'receipt_found');
  assert.equal(a.receipt.payer.name, 'Mr ABEBE KEBEDE');
  assert.equal(a.receipt.receiver.account_no, '1****6789');
  assert.equal(a.receipt.money.settled_amount, 100000);
  assert.equal(a.receipt.occurred_at, '2026-05-20T19:29:00+03:00');
  assert.equal((await interpret('cbe_legacy', cap(404, 'You Are Not Allowed to See This Data'))).outcome, 'not_found');

  const zText = `Zemen Bank Transaction Reference: ZB123 Transaction Date: 2026-05-20 10:00:00 Transaction Amount: ETB 100.00
Service Charge ETB 1.00 VAT ETB 0.15 Total Amount ETB 101.15 Sender Name: ABEBE KEBEDE Sender Account: 1234****9 Receiver Name: ALMAZ TADESSE Receiver Account: 2234****9 Status: Completed`;
  const z = await interpret('zemen', cap(200, FAKE_PDF, 'application/pdf'), withPdf(zText));
  assert.equal(z.outcome, 'receipt_found');
  assert.equal(z.receipt.money.settled_amount, 10000);
  assert.equal((await interpret('zemen', cap(404, '{"message":"Transaction not found."}', 'application/json'))).outcome, 'not_found');
});

test('a PDF with no PDF reader installed says so instead of guessing', async () => {
  const r = await interpret('zemen', cap(200, FAKE_PDF, 'application/pdf'), {});
  assert.equal(r.outcome, 'pdf_received');
  assert.match(r.reason_codes[0], /^pdf\.text_unavailable:/);
  assert.equal(r.receipt, undefined);
});

test('extractPdf reports a missing reader and never throws', async () => {
  const r = await extractPdf(FAKE_PDF);
  assert.equal(r.available, false);
  assert.ok(['unpdf_not_installed', 'pdf_read_failed'].includes(r.reason));
});

test('rowsFromItems groups by line, orders left to right, and spaces by gap', () => {
  const items = [
    { str: 'Total', x: 10, y: 100, w: 25 }, { str: '101.15', x: 200, y: 101, w: 30 },
    { str: 'Paid', x: 10, y: 120, w: 20 }, { str: 'amount', x: 31, y: 120, w: 30 }, { str: '100.00', x: 200, y: 120, w: 30 },
  ];
  assert.equal(rowsFromItems(items), 'Paid amount 100.00\nTotal 101.15');
});

// ---------- generic capture ----------
test('capture: JSON, HTML and PDF are described without a parser', async () => {
  const j = await interpret('capture', cap(200, '{"a":1,"b":{"c":"x"}}', 'application/json'));
  assert.equal(j.outcome, 'captured');
  assert.deepEqual(j.fields_raw, { a: 1, b: { c: 'x' } });
  const h = await interpret('capture', cap(200, '<table><tr><td>Amount</td><td>5</td></tr></table>'));
  assert.equal(h.fields_raw.amount, '5');
  const p = await interpret('capture', cap(200, FAKE_PDF, 'application/pdf'), {});
  assert.equal(p.outcome, 'pdf_received');
  assert.equal((await interpret('capture', cap(502, 'bad gateway'))).outcome, 'unavailable');
});

test('an unknown adapter is reported, not thrown', async () => {
  assert.equal((await interpret('nope', cap(200, ''))).outcome, 'unexpected');
});
