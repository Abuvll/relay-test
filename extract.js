// Per-provider interpretation of a captured response. No network here.
// Every adapter takes the capture { http_status, content_type, body (Buffer), text } and returns
//   { outcome, reason_codes, receipt?, fields_raw?, parse?, raw_text?, notes? }
// outcome is one of: receipt_found, not_found, unreadable, rejected, blocked, unavailable,
// pdf_received, captured, unexpected. Most formats here were read from Cheki's code and tests,
// not from real receipts, so a result that parses is evidence and a result that does not is a lead:
// fields_raw and raw_text show what the provider actually sent.
import { htmlToTokens, decodeEntities, extractReceipt as extractTelebirr } from './receipt.js';
import {
  blankReceipt,
  boundedCopy,
  clean,
  maskFirstLast4,
  parseBlock,
  pick,
  santim,
  setDate,
  statusFrom,
} from './common.js';
import { extractPdf, isPdf } from './pdf.js';

const tryJson = (t) => {
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
};
const flat = (html) => htmlToTokens(html).join(' ');
const rawTokens = (tokens) => tokens.slice(0, 300).map((t) => t.slice(0, 200));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------- shared outcomes ----------
const out = (outcome, reason_codes = [], extra = {}) => ({ outcome, reason_codes, ...extra });
const notFound = (extra) => out('not_found', ['receipt.not_found'], extra);

function httpProblem(cap) {
  const s = cap.http_status;
  if (s === 403 || s === 451) return out('blocked', ['provider.blocked']);
  if (s === 429) return out('unavailable', ['provider.rate_limited']);
  if (s >= 500) return out('unavailable', ['provider.http_' + s]);
  return out('unexpected', ['provider.http_' + s]);
}

// A record that parsed to an amount and at least one party is a receipt; anything less is unreadable
// and still returned, so the missing fields are visible.
function finish(r, fieldsRaw, notes, opts = {}) {
  const hasParty = [r.payer, r.receiver].some((p) => p.name || p.account_no || p.phone);
  const ok = r.money.settled_amount != null && hasParty;
  return {
    outcome: ok ? 'receipt_found' : 'unreadable',
    reason_codes: ok ? [] : ['receipt.unreadable'],
    receipt: r,
    fields_raw: fieldsRaw,
    parse: parseBlock(r, notes, opts.formula === true),
    ...(opts.raw_text ? { raw_text: opts.raw_text } : {}),
  };
}

// "Label value Label value" text: each value runs to the next known label. First hit per label wins.
export function sliceByLabels(text, labels, flags = 'g') {
  const re = new RegExp(`(?<![A-Za-z])(${[...labels].sort((a, b) => b.length - a.length).map(esc).join('|')})`, flags);
  const hits = [...String(text).matchAll(re)];
  const found = {};
  hits.forEach((m, i) => {
    const label = labels.find((l) => l.toLowerCase() === m[1].toLowerCase());
    const end = i + 1 < hits.length ? hits[i + 1].index : text.length;
    const value = text.slice(m.index + m[1].length, end).replace(/^[\s:]+/, '').trim();
    if (label && found[label] === undefined) found[label] = value;
  });
  return found;
}

// Table-aware flattening: one line per row, "label: value" for two cells.
export function htmlToLines(html) {
  const text = decodeEntities(
    String(html)
      .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '\n')
      .replace(/<!--[\s\S]*?-->/g, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/t[dh]>\s*<t[dh][^>]*>/gi, ':\t')
      .replace(/<\/(tr|div|p|li|h\d)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  );
  return text
    .split('\n')
    .map((l) => l.replace(/[ \u00a0]+/g, ' ').trim())
    .filter(Boolean);
}

function labelPairs(lines) {
  const fields = {};
  for (const line of lines) {
    const m = line.match(/^([^:\t]{2,60}?)\s*[:\t]+\s*(.+)$/);
    if (!m) continue;
    const k = m[1].trim().toLowerCase();
    if (fields[k] === undefined) fields[k] = m[2].trim();
  }
  return fields;
}

// ---------- Telebirr (HTML) ----------
function telebirr(cap, ctx) {
  const s = cap.http_status;
  if (s === 404 || s === 410) return notFound();
  if (s !== 200) return httpProblem(cap);
  const x = extractTelebirr(cap.text, ctx.ref);
  return {
    outcome: x.receipt_found ? 'receipt_found' : 'unreadable',
    reason_codes: x.reason_codes,
    receipt: x.receipt,
    fields_raw: x.fields_raw,
    parse: { ...x.parse, totals_formula_confirmed: true },
    raw_text: rawTokens(x.tokens),
  };
}

// ---------- CBE (JSON) ----------
function cbe(cap) {
  const s = cap.http_status;
  const t = cap.text;
  if (s === 400 && /missing headers/i.test(t)) {
    return out('rejected', ['provider.request_rejected'], { notes: ['cbe_headers_rejected'] });
  }
  if ((s === 500 || s === 404) && /invalid or tampered|not found/i.test(t)) return notFound();
  if (s !== 200) return httpProblem(cap);
  const j = tryJson(t);
  if (!j || typeof j !== 'object' || Array.isArray(j)) return out('unreadable', ['receipt.unreadable']);

  const notes = [];
  const r = blankReceipt('cbe', 'cbe-json');
  r.reference = clean(pick(j, ['transactionId', 'transactionReference', 'referenceNo', 'reference', 'ftReference', 'id']));
  r.payer.name = clean(j.debitAccountHolder);
  r.payer.account_no = clean(j.debitAccountNo);
  r.receiver.name = clean(j.creditAccountHolder);
  r.receiver.account_no = clean(j.creditAccountNo);
  r.money.settled_amount = santim(j.amountCredited) ?? santim(j.amountDebited);
  r.money.currency = clean(j.creditCurrency) ?? 'ETB';
  r.payment.reason = clean(Array.isArray(j.paymentDetails) ? j.paymentDetails[0] : j.paymentDetails);
  setDate(r, Array.isArray(j.dateTimes) ? j.dateTimes[0] : j.dateTimes, undefined, notes);
  if (j.amountDebited != null) r.extras.amount_debited = santim(j.amountDebited);
  // The JSON is richer than the old PDF (commissions, taxes, processing dates) but its field names
  // are unconfirmed. Anything that looks like a fee or tax goes to extras so it is not lost.
  for (const [k, v] of Object.entries(j)) {
    if (/commission|charge|fee|tax|vat/i.test(k) && santim(v) != null) r.extras[k] = santim(v);
  }
  return finish(r, boundedCopy(j), notes);
}

// ---------- CBE legacy (PDF, FT reference + last 8 digits) ----------
export function parseCbeLegacyText(text) {
  if (!text || !text.includes('Commercial Bank of Ethiopia')) return null;
  const r = blankReceipt('cbe', 'cbe-ft-pdf');
  const notes = [];
  const payer = text.match(/Payer\s*(?:\n+|\s+)?(Mr\s+|Mrs\s+|Ms\s+)?(.+?)(?:\n|$|Account|Receiver)/);
  if (payer) r.payer.name = clean(((payer[1] || '') + (payer[2] || '')).trim());
  const receiver = text.match(/Receiver\s*(?:\n+|\s+)?(.+?)(?:\n|$|Account|Payment)/);
  if (receiver) r.receiver.name = clean(receiver[1]);
  const accounts = [...text.matchAll(/Account\s*([0-9*]+)/g)].map((m) => m[1]);
  r.payer.account_no = accounts[0] ?? null;
  r.receiver.account_no = accounts[1] ?? null;
  const amount = text.match(/Transferred Amount\s*([0-9,]+\.\d{2})\s*ETB/);
  if (amount) r.money.settled_amount = santim(amount[1]);
  const date = text.match(/Payment Date & Time\s*(\d{1,2}\/\d{1,2}\/\d{4}),?\s*(\d{1,2}:\d{2}:\d{2})\s*(AM|PM)?/);
  if (date) setDate(r, `${date[1]} ${date[2]}${date[3] ? ' ' + date[3] : ''}`, 'mdy', notes);
  const ref = text.match(/Reference No\.?\s*\(VAT Invoice No\)?\s*(\S+)/);
  if (ref) r.reference = ref[1];
  const branch = text.match(/([A-Z][A-Z ]+?)\s*\n?\s*Payment\s*\/\s*Transaction Information/);
  if (branch) r.payment.branch = clean(branch[1]);
  const reason = text.match(/Reason\s*\/\s*Type of service\s*(.+?)(?:\n|$|Transferred)/);
  if (reason) r.payment.reason = clean(reason[1]);
  notes.push('date_order_mdy');
  return { receipt: r, notes };
}

// ---------- BOA (JSON) ----------
function boa(cap) {
  const s = cap.http_status;
  if (s !== 200) return httpProblem(cap);
  const j = tryJson(cap.text);
  const row = Array.isArray(j?.body) ? j.body[0] : undefined;
  if (!row || typeof row !== 'object') return out('unreadable', ['receipt.unreadable']);
  if (row["Payer's Name"] === 'Invalid reference number') return notFound();

  const notes = [];
  const r = blankReceipt('boa', 'boa-slip-json');
  r.reference = clean(row['Transaction Reference']);
  r.transaction_type = clean(row['Transaction Type']);
  r.payer.name = clean(row['Source Account Name']) ?? clean(row["Payer's Name"]);
  r.payer.account_no = clean(row['Source Account']);
  r.receiver.name = clean(row["Receiver's Name"]);
  r.receiver.account_no = clean(row["Receiver's Account"]);
  r.money.settled_amount = santim(row['Transferred Amount']);
  r.money.amount_in_words = clean(row['Transferred Amount in word']);
  r.money.service_fee = santim(row['Service Charge']);
  r.money.total_paid = santim(row['Total Amount including VAT']);
  r.money.currency = clean(row.currency) ?? 'ETB';
  // "VAT (15%)" was 15% of the transferred amount on the one fee receipt Cheki saw, so it is not
  // assumed to be VAT on the service fee. It stays in extras.
  if (row['VAT (15%)'] != null) r.extras.vat_15 = santim(row['VAT (15%)']);
  r.payment.reason = clean(row['Payment Reference']) ?? clean(row.Narrative);
  setDate(r, row['Transaction Date'], undefined, notes);
  return finish(r, boundedCopy(row), notes);
}

// ---------- Dashen (HTML) ----------
const DASHEN_LABELS = [
  'Sender Name:', 'Sender Account Number:', 'Transaction Channel:', 'Service Type:', 'Narrative:',
  'Receiver Name:', 'Beneficiary Bank Name:', 'Institution Name:', 'Instituton Name:',
  'Receiver Account Number:', 'Transaction Reference:', 'Transfer Reference:', 'Transaction Date:',
  'Transaction Amount', 'Service Charge', 'Excise Tax (15%):', 'DRRF Fee', 'VAT (15%):', 'Penalty Fee',
  'Income Tax Fee', 'Tax', 'Interest Fee', 'Stamp Duty', 'Discount Amount', 'Total',
];

function dashen(cap) {
  const s = cap.http_status;
  if (s === 400 || s === 404) return notFound();
  if (s !== 200) return httpProblem(cap);
  const text = flat(cap.text);
  if (!text.includes('Dashen Bank')) return out('unreadable', ['receipt.unreadable'], { raw_text: rawTokens(htmlToTokens(cap.text)) });
  const v = sliceByLabels(text, DASHEN_LABELS);
  const notes = [];
  const r = blankReceipt('dashen', 'dashen-html');
  r.reference = clean(v['Transaction Reference:']);
  r.payer.name = clean(v['Sender Name:']);
  r.payer.account_no = clean(v['Sender Account Number:']);
  r.receiver.name = clean(v['Receiver Name:']);
  r.receiver.account_no = clean(v['Receiver Account Number:']);
  r.money.settled_amount = santim(v['Transaction Amount']);
  r.money.service_fee = santim(v['Service Charge']);
  r.money.vat = santim(v['VAT (15%):']);
  r.money.stamp_duty = santim(v['Stamp Duty']);
  r.money.discount_amount = santim(v['Discount Amount']);
  r.money.total_paid = santim(v.Total);
  r.payment.reason = clean(v['Narrative:']);
  r.payment.channel = clean(v['Transaction Channel:']);
  r.transaction_type = clean(v['Service Type:']);
  for (const k of ['Transfer Reference:', 'Beneficiary Bank Name:', 'Institution Name:', 'Instituton Name:', 'Excise Tax (15%):', 'DRRF Fee', 'Penalty Fee', 'Income Tax Fee', 'Tax', 'Interest Fee']) {
    if (clean(v[k])) r.extras[k.replace(/[:()%]/g, '').trim().toLowerCase().replace(/\s+/g, '_')] = clean(v[k]);
  }
  const rawDate = clean(v['Transaction Date:']);
  const m = rawDate?.match(/[A-Z][a-z]{2}\s+\d{1,2},\s+\d{4},?\s+\d{1,2}:\d{2}:\d{2}\s*(?:am|pm)/i);
  setDate(r, m ? m[0] : rawDate, undefined, notes);
  return finish(r, v, notes, { raw_text: rawTokens(htmlToTokens(cap.text)) });
}

// ---------- Awash (HTML) ----------
function awash(cap) {
  const s = cap.http_status;
  if (s === 404) return notFound();
  if (s !== 200) return httpProblem(cap);
  const tokens = htmlToTokens(cap.text);
  if (tokens.some((t) => /receipt not found|invalid receipt/i.test(t)) && !tokens.some((t) => /^transaction\s*(\/\s*payment\s*)?information$/i.test(t))) {
    return notFound();
  }
  // Rows are "label", ":", "value" cells (or "label: value"). The customer block and the transaction
  // block reuse labels, so each pair is filed under the section heading above it.
  const sections = { company: {}, customer: {}, txn: {} };
  let section = 'company';
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^customer information$/i.test(t)) section = 'customer';
    else if (/^company information$/i.test(t)) section = 'company';
    else if (/^(transaction\s*\/\s*payment|payment|transaction)\s*information$/i.test(t)) section = 'txn';
    let label = null;
    let value = null;
    if (tokens[i + 1] === ':' && i + 2 < tokens.length) {
      label = t;
      value = tokens[i + 2];
      i += 2;
    } else {
      const m = t.match(/^([^:]{2,40}):\s*(.+)$/);
      if (m) [label, value] = [m[1].trim(), m[2].trim()];
    }
    if (label && sections[section][label.toLowerCase()] === undefined) sections[section][label.toLowerCase()] = value;
  }
  const { customer: c, txn: x } = sections;
  const notes = [];
  const r = blankReceipt('awash', 'awash-html');
  r.reference = clean(x['transaction id']);
  r.transaction_type = clean(x['transaction type']);
  r.payer.name = clean(x['sender name']) ?? clean(c['customer name']);
  r.payer.account_no = clean(x['sender account']) ?? clean(x['source account']) ?? clean(c['account no']);
  r.receiver.name = clean(x['receiver name']) ?? clean(x['beneficiary name']) ?? clean(x.merchant) ?? clean(x['recipient name']);
  r.receiver.account_no =
    clean(x['receiver account']) ?? clean(x['beneficiary account']) ?? clean(x['till number']) ?? clean(x.recipient) ?? clean(x['phone number']);
  r.money.settled_amount = santim(x.amount);
  r.money.service_fee = santim(x.charge);
  r.money.vat = santim(x.vat);
  r.payment.reason = clean(x.reason);
  r.payment.branch = clean(c.branch);
  setDate(r, x['transaction date'] ?? x['transaction time'], undefined, notes);
  if (!r.reference) notes.push('no_transaction_id_printed');
  if (/\/(bank|wallet)$/i.test(r.receiver.account_no ?? '')) notes.push('receiver_account_has_type_suffix');
  return finish(r, { customer: c, transaction: x }, notes, { raw_text: rawTokens(tokens) });
}

// ---------- Siinqee (HTML, PDF also read) ----------
const SIINQEE_LABELS = [
  'Reference No', 'Payer Account', 'Payer Name', 'Transaction Date', 'Currency', 'Transaction Description',
  'Receiver Account', 'Receiver Name', 'Transferred Amount', 'Charge Amount', 'VAT Amount', 'Disaster Fund',
  'Total Amount', 'Amount in Words', 'Amount', 'Transaction Details', 'Customer Information',
  'Company Address & Other Information', 'Customer Name', 'Customer Phone', 'VAT Registration No',
  'Address Line', 'Address', 'Region', 'City', 'TIN', 'Branch', 'Phone', 'Email', 'Website',
];

function siinqeeFromText(text, notes) {
  const v = sliceByLabels(text, SIINQEE_LABELS);
  const r = blankReceipt('siinqee', 'siinqee-html');
  r.reference = clean(v['Reference No']);
  r.payer.account_no = clean(v['Payer Account']);
  r.payer.name = clean(v['Payer Name']);
  r.receiver.account_no = clean(v['Receiver Account']);
  r.receiver.name = clean(v['Receiver Name']);
  r.transaction_type = clean(v['Transaction Description']);
  r.money.settled_amount = santim(v['Transferred Amount']) ?? santim(v.Amount);
  r.money.service_fee = santim(v['Charge Amount']);
  r.money.vat = santim(v['VAT Amount']);
  r.money.other_fees = santim(v['Disaster Fund']);
  r.money.total_paid = santim(v['Total Amount']);
  r.money.amount_in_words = clean(v['Amount in Words']);
  r.money.currency = clean(v.Currency) ?? 'ETB';
  if (/transaction\s+is\s+successful/i.test(text)) r.status = statusFrom('Transaction is successful!');
  setDate(r, v['Transaction Date'], 'dmy', notes);
  notes.push('date_order_dmy');
  return { r, v };
}

async function siinqee(cap, ctx) {
  const s = cap.http_status;
  if (s === 404) return notFound();
  if (s !== 200) return httpProblem(cap);
  const notes = [];
  let text;
  let tokens = [];
  if (isPdf(cap.body)) {
    const pdf = await (ctx.pdf ?? extractPdf)(cap.body);
    if (!pdf.available) return out('pdf_received', ['pdf.text_unavailable:' + pdf.reason], { notes: ['siinqee_pdf'] });
    text = pdf.text.replace(/\s+/g, ' ');
  } else {
    tokens = htmlToTokens(cap.text);
    text = tokens.join(' ');
  }
  const { r, v } = siinqeeFromText(text, notes);
  const res = finish(r, v, notes, { raw_text: tokens.length ? rawTokens(tokens) : undefined });
  // Siinqee's own success line plus the exact reference asked for is what "confirmed" means there.
  if (res.outcome === 'receipt_found' && !r.status.printed) {
    res.outcome = 'unreadable';
    res.reason_codes = ['receipt.not_confirmed'];
  }
  if (res.outcome === 'receipt_found' && ctx.ref && r.reference !== ctx.ref) {
    res.outcome = 'unreadable';
    res.reason_codes = ['receipt.reference_mismatch'];
  }
  return res;
}

// ---------- eBirr (HTML, many banks on one platform) ----------
const EBIRR_BANKS = {
  nib: 'Nib International Bank', wegagen: 'Wegagen Bank', ahadu: 'Ahadu Bank',
  kaafimf: 'KAAFI Microfinance', coop: 'Cooperative Bank of Oromia', siinqee: 'Siinqee Bank',
};

function ebirr(cap, ctx) {
  const s = cap.http_status;
  if (s === 404) return notFound({ notes: ['route_missing_or_unknown_token'] });
  if (s !== 200) return httpProblem(cap);
  if (/Not Found Page/i.test(cap.text)) return notFound();
  const lines = htmlToLines(cap.text);
  const f = labelPairs(lines);
  const g = (...keys) => clean(pick(f, keys));
  const notes = [];
  const r = blankReceipt('ebirr', 'ebirr-html');
  r.reference = g('reference', 'transaction id', 'ref', 'transaction reference');
  r.payer.name = g('sender', 'payer', 'from', 'sender name', 'payer name');
  r.payer.account_no = g('sender account', 'from account', 'payer account');
  r.payer.phone = g('phone', 'mobile', 'phone number');
  r.receiver.name = g('receiver', 'payee', 'to', 'receiver name', 'beneficiary');
  r.receiver.account_no = g('receiver account', 'to account', 'payee account');
  r.money.settled_amount = santim(g('amount', 'transferred amount', 'transfer amount'));
  r.status = statusFrom(g('status', 'transaction status'));
  setDate(r, g('date', 'transaction date', 'time'), undefined, notes);
  if (ctx.tenant) r.extras.issuer = EBIRR_BANKS[ctx.tenant] ?? ctx.tenant;
  return finish(r, f, notes, { raw_text: rawTokens(lines) });
}

// ---------- ZamZam (JSON, restricted: needs a credential) ----------
function zamzam(cap, ctx) {
  const s = cap.http_status;
  if (s === 401 || s === 403) return out('rejected', ['provider.credential_rejected']);
  if (s !== 200) return httpProblem(cap);
  const body = cap.text.trim();
  const row = tryJson(body);
  if (row === null) return notFound();
  if (!row || typeof row !== 'object' || Array.isArray(row)) return out('unreadable', ['receipt.unreadable']);
  if (!clean(row.id) || (ctx.ref && clean(row.id) !== String(ctx.ref))) {
    return out('unreadable', ['receipt.reference_mismatch'], { fields_raw: boundedCopy(row) });
  }
  const notes = [];
  const r = blankReceipt('zamzam', 'zamzam-json');
  r.reference = clean(row.reference);
  r.transaction_type = clean(row.trn_DESCRIPTION);
  r.money.settled_amount = santim(row.amount);
  r.money.vat = santim(row.vat);
  r.money.currency = clean(row.currency) ?? 'ETB';
  // name/acc_NUM belong to the ZamZam account holder; drcr says which side they were on. The side
  // is inferred, not documented. The record carries the FULL account number; it is masked here.
  const holder = { name: clean(row.name), account_no: maskFirstLast4(row.acc_NUM) };
  const other = clean(row.other_NAME);
  const side = clean(row.drcr)?.toUpperCase();
  if (side === 'D') {
    Object.assign(r.payer, holder);
    r.receiver.name = other;
  } else if (side === 'C') {
    Object.assign(r.receiver, holder);
    r.payer.name = other;
  } else notes.push('party_side_unknown');
  notes.push('party_side_inferred', 'account_masked_by_relay');
  setDate(r, row.dt, undefined, notes);
  const safe = { ...boundedCopy(row), acc_NUM: maskFirstLast4(row.acc_NUM) };
  return finish(r, safe, notes);
}

// ---------- Wegagen (JSON) ----------
const WEGAGEN_NOT_FOUND = 'Transaction not found in Daily or History';

// Wegagen's own display mask (the Ql function in its receipt app): 13 chars keep 1+7, 12 keep 4+2,
// 10 keep 2+2, anything else is fully hidden.
export function wegagenMask(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return null;
  if (s.length === 13) return `${s.substring(0, 1)}*****${s.substring(6, 13)}`;
  if (s.length === 12) return `${s.substring(0, 4)}*****${s.substring(10)}`;
  if (s.length === 10) return `${s.substring(0, 2)}*****${s.substring(8)}`;
  return '*****';
}

function wegagen(cap, ctx) {
  const s = cap.http_status;
  if (s !== 200) return httpProblem(cap);
  const body = cap.text.trim();
  if (body.startsWith(WEGAGEN_NOT_FOUND) || body.startsWith(`"${WEGAGEN_NOT_FOUND}`)) return notFound();
  const row = tryJson(body);
  if (!row || typeof row !== 'object' || Array.isArray(row)) return out('unreadable', ['receipt.unreadable']);
  const ref = clean(row.trnRefNo);
  if (!ref || (ctx.ref && !String(ctx.ref).toUpperCase().startsWith(ref.toUpperCase()))) {
    return out('unreadable', ['receipt.reference_mismatch'], { fields_raw: boundedCopy(row) });
  }
  const notes = ['account_masked_by_relay'];
  const acct = (v) => {
    const a = clean(typeof v === 'string' ? v.trim() : v);
    return a ? wegagenMask(String(a)) : null;
  };
  const r = blankReceipt('wegagen', 'wegagen-json');
  r.reference = ref;
  r.transaction_type = clean(row.paymentMethod);
  r.payer.name = clean(row.sender_name);
  r.payer.account_no = acct(row.sender_account);
  r.receiver.name = clean(row.receiver_name);
  r.receiver.account_no = acct(row.receiver_account);
  r.money.settled_amount = santim(row.txnAmount);
  r.money.service_fee = santim(row.charge);
  r.money.vat = santim(row.vat);
  r.money.currency = clean(row.currency) ?? 'ETB';
  r.payment.reason = clean(row.narrative);
  // trnDt carries a trailing Z (UTC). It is an instant, so it is kept as one.
  setDate(r, row.trnDt, undefined, notes);
  if (r.occurred_at_precision === 'minute' || r.occurred_at_precision === 'second') notes.push('date_is_utc_instant');
  const safe = boundedCopy(row);
  for (const k of ['accNo', 'sender_account', 'receiver_account']) if (k in safe) safe[k] = acct(row[k]);
  // messageStatus is the SMS delivery state, not the transaction state, so status stays unknown.
  return finish(r, safe, notes);
}

// ---------- Bunna (JSON) ----------
function bunna(cap) {
  const s = cap.http_status;
  if (s !== 200) return httpProblem(cap);
  const j = tryJson(cap.text);
  if (!j || typeof j !== 'object') return out('unreadable', ['receipt.unreadable']);
  if (j.status === 'FAILURE' || !j.receipt) {
    // Bunna gives the same FAILURE for an unknown token, a malformed one and probably its own errors.
    return notFound({ notes: ['bunna_failure_is_ambiguous'] });
  }
  const row = j.receipt;
  const notes = ['account_masked_by_relay'];
  const mask = (v) => {
    const a = clean(v);
    return a && a.includes('*') ? a : maskFirstLast4(a);
  };
  const r = blankReceipt('bunna', 'bunna-json');
  r.reference = clean(row.tranId);
  r.transaction_type = clean(row.tranType) ?? clean(row.typeOfService);
  r.payer.name = clean(row.drAccountName);
  r.payer.account_no = mask(row.drAccount);
  r.receiver.name = clean(row.crAccountName);
  r.receiver.account_no = mask(row.crAccount);
  r.money.settled_amount = santim(row.amount);
  r.money.currency = clean(row.currency) ?? 'ETB';
  setDate(r, row.tranDate, undefined, notes);
  // serviceCharge, vat, totalAmount, netAmount, disasterAmount were all 0.0 on the one receipt Cheki saw
  // (including the total), so they look unfilled. They stay in extras, not in the fee fields.
  for (const k of ['serviceCharge', 'vat', 'totalAmount', 'netAmount', 'disasterAmount']) {
    if (row[k] != null) r.extras[k] = santim(row[k]);
  }
  return finish(r, boundedCopy(row), notes);
}

// ---------- PDF providers ----------
function pdfUnavailable(cap, pdf, format) {
  return out('pdf_received', ['pdf.text_unavailable:' + pdf.reason], {
    notes: [format + '_pdf_bytes_' + cap.body.length, pdf.detail].filter(Boolean),
  });
}

async function withPdf(cap, ctx, format, parse) {
  const s = cap.http_status;
  if (!isPdf(cap.body)) return null;
  if (s !== 200) return httpProblem(cap);
  const pdf = await (ctx.pdf ?? extractPdf)(cap.body);
  if (!pdf.available) return pdfUnavailable(cap, pdf, format);
  return parse(pdf);
}

async function cbeLegacy(cap, ctx) {
  const s = cap.http_status;
  if (s === 404) return notFound({ notes: ['you_are_not_allowed_to_see_this_data'] });
  const viaPdf = await withPdf(cap, ctx, 'cbe-ft', (pdf) => {
    const p = parseCbeLegacyText(pdf.text);
    if (!p) return out('unreadable', ['receipt.unreadable'], { raw_text: pdf.text.split('\n').slice(0, 120) });
    return finish(p.receipt, { text: pdf.text.slice(0, 2000) }, p.notes);
  });
  if (viaPdf) return viaPdf;
  return s === 200 ? out('unexpected', ['provider.not_a_pdf']) : httpProblem(cap);
}

// Zemen: label/value text. Unconfirmed against a real receipt.
const ZEMEN_LABELS = [
  'Transaction Reference:', 'Transaction Date:', 'Transaction Amount:', 'Service Charge', 'VAT', 'Total Amount',
  'Sender Name:', 'Sender Account:', 'Receiver Name:', 'Receiver Account:', 'Receiver Bank:', 'Narrative:',
  'Payment Reason:', 'Status:', 'Currency:',
];

async function zemen(cap, ctx) {
  const s = cap.http_status;
  if (s === 404) return notFound();
  const viaPdf = await withPdf(cap, ctx, 'zemen', (pdf) => {
    if (!pdf.text.includes('Zemen') && !pdf.text.includes('ETTB')) return out('unreadable', ['receipt.unreadable'], { raw_text: pdf.text.split('\n').slice(0, 120) });
    const v = sliceByLabels(pdf.text.replace(/\s+/g, ' '), ZEMEN_LABELS);
    const notes = [];
    const r = blankReceipt('zemen', 'zemen-pdf');
    r.reference = clean(v['Transaction Reference:']);
    r.payer.name = clean(v['Sender Name:']);
    r.payer.account_no = clean(v['Sender Account:']);
    r.receiver.name = clean(v['Receiver Name:']);
    r.receiver.account_no = clean(v['Receiver Account:']);
    r.money.settled_amount = santim(v['Transaction Amount:']) ?? santim(v['Total Amount']);
    r.money.service_fee = santim(v['Service Charge']);
    r.money.vat = santim(v.VAT);
    r.money.total_paid = santim(v['Total Amount']);
    r.money.currency = clean(v['Currency:']) ?? 'ETB';
    r.payment.reason = clean(v['Narrative:']) ?? clean(v['Payment Reason:']);
    r.status = statusFrom(v['Status:']);
    setDate(r, v['Transaction Date:'], undefined, notes);
    return finish(r, v, notes);
  });
  if (viaPdf) return viaPdf;
  return s === 200 ? out('unexpected', ['provider.not_a_pdf']) : httpProblem(cap);
}

// M-Pesa: JSON envelope { responseCode, responseDescription, base64Data } holding a PDF. Inferred from
// other open-source verifiers; nothing here has been seen on a real receipt.
const MPESA_LABELS = [
  'PAYER NAME', 'SENDER NAME', 'BUYER NAME', 'PAYER PHONE NUMBER', 'SENDER NUMBER', 'BUYER PHONE NUMBER',
  'RECEIVER NAME', 'RECEIVER BUSINESS NAME', 'RECEIVER NUMBER', 'RECEIVER ACCOUNT NUMBER', 'RECEIVER BUSINESS NUMBER',
  'TRANSACTION ID', 'SERVICE FEE', '+ 15% VAT', 'DISCOUNT', 'TOTAL', 'TOTAL AMOUNT IN WORDS', 'PAYMENT METHOD',
  'TRANSACTION TYPE', 'PAYMENT CHANNEL', 'PAYMENT REASON', 'TRANSACTION STATUS', 'SETTLED AMOUNT', 'RECEIPT NO',
  'PAYMENT DATE', 'BANK NAME', 'PACKAGE DETAILS', 'VALIDITY PERIOD', 'TRANSACTION INFORMATION', 'TRANSACTION DETAIL',
  'SCAN TO VERIFY', 'THANK YOU',
];
const ETHIOPIC = /[\u1200-\u139F\u2D80-\u2DDF\uAB00-\uAB2F]+(?:\s*\/\s*)?/g;

export function parseMpesaText(rawText) {
  const text = rawText.replace(ETHIOPIC, ' ').replace(/\s+/g, ' ');
  const v = sliceByLabels(text, MPESA_LABELS, 'gi');
  const get = (l) => clean(v[l]);
  const notes = ['date_order_assumed_dmy'];
  const r = blankReceipt('mpesa', 'mpesa-pdf');
  r.reference = get('TRANSACTION ID');
  r.payer.name = get('PAYER NAME') ?? get('SENDER NAME') ?? get('BUYER NAME');
  r.payer.phone = get('PAYER PHONE NUMBER') ?? get('SENDER NUMBER') ?? get('BUYER PHONE NUMBER');
  r.receiver.name = get('RECEIVER NAME') ?? get('RECEIVER BUSINESS NAME');
  r.receiver.account_no = get('RECEIVER NUMBER') ?? get('RECEIVER ACCOUNT NUMBER') ?? get('RECEIVER BUSINESS NUMBER');
  r.money.service_fee = santim(get('SERVICE FEE'));
  r.money.service_fee_vat = santim(get('+ 15% VAT'));
  r.money.discount_amount = santim(get('DISCOUNT'));
  r.money.total_paid = santim(get('TOTAL'));
  r.money.amount_in_words = get('TOTAL AMOUNT IN WORDS');
  r.transaction_type = get('TRANSACTION TYPE');
  r.payment.mode = get('PAYMENT METHOD');
  r.payment.channel = get('PAYMENT CHANNEL');
  r.payment.reason = get('PAYMENT REASON');
  r.status = statusFrom(get('TRANSACTION STATUS'));
  // The header row prints RECEIPT NO / PAYMENT DATE / SETTLED AMOUNT, then one row of values.
  const hdr = get('SETTLED AMOUNT');
  const row = hdr?.match(/([A-Z0-9]{6,20})\s+(\d{1,4}[-/]\d{1,2}[-/]\d{1,4}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?)\s+([\d,]+(?:\.\d+)?)/i);
  if (row) {
    r.extras.receipt_no = row[1];
    r.money.settled_amount = santim(row[3]);
    setDate(r, row[2], /^\d{4}/.test(row[2]) ? undefined : 'dmy', notes);
  } else notes.push('settled_row_not_matched');
  return { r, v, notes };
}

async function mpesa(cap, ctx) {
  const s = cap.http_status;
  if (s !== 200) return httpProblem(cap);
  const env = tryJson(cap.text);
  if (!env || typeof env !== 'object') return out('unreadable', ['receipt.unreadable'], { notes: ['envelope_not_json'] });
  if (String(env.responseCode) !== '0' || !env.base64Data) {
    return notFound({ notes: ['mpesa_upstream_error', clean(env.responseDescription)?.slice(0, 120)].filter(Boolean) });
  }
  const pdfBuf = Buffer.from(String(env.base64Data), 'base64');
  if (!isPdf(pdfBuf)) return out('unreadable', ['receipt.unreadable'], { notes: ['base64_is_not_a_pdf'] });
  const pdf = await (ctx.pdf ?? extractPdf)(pdfBuf);
  if (!pdf.available) return pdfUnavailable({ body: pdfBuf }, pdf, 'mpesa');
  const { r, v, notes } = parseMpesaText(pdf.rows || pdf.text);
  return finish(r, v, notes, { raw_text: (pdf.rows || pdf.text).split('\n').slice(0, 120) });
}

// CBE Birr: a PDF laid out as "Label value" rows, or (for a wrong TID/phone pair) an empty ReportViewer shell.
const CBEBIRR_LABELS = [
  'Debit Account', 'Credit Account', 'Receiver Name', 'Order ID', 'Transaction Status', 'Reference',
  'Total Paid Amount', 'Paid amount', 'Service charge', 'Disaster Response Fee', 'VAT', 'Tip',
  'Total Amount in word', 'Payment Reason', 'Payment Channel', 'Receipt Number', 'Transaction Date',
];

function splitParty(v) {
  const s = clean(v);
  if (!s) return { number: null, name: null };
  const m = s.match(/^(\+?\d[\d*]{6,})\s*-\s*(.+)$/);
  return m ? { number: m[1], name: clean(m[2]) } : { number: null, name: s };
}

export function parseCbeBirrText(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const sorted = [...CBEBIRR_LABELS].sort((a, b) => b.length - a.length);
  const f = {};
  for (const line of lines) {
    if (line.length > 300) continue;
    const m = line.match(/^([^:\t]+?)\s*(?::|\t)\s*(.+)$/);
    let key;
    let value;
    if (m && CBEBIRR_LABELS.some((l) => l.toLowerCase() === m[1].trim().toLowerCase())) {
      key = m[1].trim().toLowerCase();
      value = m[2].trim();
    } else {
      const lower = line.toLowerCase();
      const label = sorted.find((l) => lower.startsWith(l.toLowerCase()) && /[\s:]/.test(line.charAt(l.length)));
      if (label) {
        key = label.toLowerCase();
        value = line.slice(label.length).replace(/^[\s:]+/, '').trim();
      }
    }
    if (key && value && f[key] === undefined) f[key] = value;
  }
  const notes = ['date_order_ymd'];
  const r = blankReceipt('cbebirr', 'cbebirr-pdf');
  const debit = splitParty(f['debit account']);
  const credit = splitParty(f['credit account']);
  const receiver = splitParty(f['receiver name']);
  r.payer.name = debit.name;
  r.payer.phone = debit.number;
  r.receiver.name = receiver.name ?? credit.name;
  r.receiver.account_no = credit.number ?? receiver.number;
  r.receiver.phone = receiver.number;
  r.status = statusFrom(f['transaction status']);
  r.reference = clean(f.reference);
  r.extras.order_id = clean(f['order id']);
  // "<receipt number> <yyyy-mm-dd HH:MM> <amount>"
  const row = text.match(/(?:^|[^A-Za-z0-9])([A-Z0-9]{10,12})[ \t]{0,4}(\d{4}-\d{2}-\d{2}[ \t]{1,4}\d{2}:\d{2}(?::\d{2})?)[ \t]{0,4}(\d[\d,]{0,20}(?:\.\d{1,2})?)/m);
  if (row) {
    r.extras.receipt_number = row[1];
    setDate(r, row[2].replace(/\s+/g, ' '), undefined, notes);
    r.money.settled_amount = santim(row[3]);
  }
  r.money.settled_amount = santim(f['paid amount']) ?? r.money.settled_amount;
  r.money.service_fee = santim(f['service charge']);
  r.money.vat = santim(f.vat);
  r.money.other_fees = (santim(f['disaster response fee']) ?? 0) + (santim(f.tip) ?? 0) || null;
  r.money.total_paid = santim(f['total paid amount']);
  r.money.amount_in_words = clean(f['total amount in word']);
  r.payment.reason = clean(f['payment reason']);
  r.payment.channel = clean(f['payment channel']);
  if (!row) notes.push('detail_row_not_matched');
  return { r, f, notes };
}

async function cbebirr(cap, ctx) {
  const s = cap.http_status;
  if (s !== 200) return httpProblem(cap);
  if (!isPdf(cap.body)) {
    const html = cap.body.toString('utf8');
    const lines = htmlToLines(html);
    const hasLabels = lines.some((l) => /debit account|credit account|paid amount/i.test(l));
    if (/ReportViewer|Telerik/i.test(html) && !hasLabels) {
      // A wrong TID/phone pair and an unknown TID give the same empty page, so this is never "fake".
      return notFound({ reason_codes: ['receipt.not_found_or_mismatch'], notes: ['empty_report_shell'] });
    }
    if (!hasLabels) return out('unexpected', ['provider.not_a_pdf'], { raw_text: rawTokens(lines) });
    const { r, f, notes } = parseCbeBirrText(lines.join('\n'));
    return finish(r, f, notes, { raw_text: rawTokens(lines) });
  }
  const pdf = await (ctx.pdf ?? extractPdf)(cap.body);
  if (!pdf.available) return pdfUnavailable(cap, pdf, 'cbebirr');
  const { r, f, notes } = parseCbeBirrText(pdf.rows || pdf.text);
  return finish(r, f, notes, { raw_text: (pdf.rows || pdf.text).split('\n').slice(0, 120) });
}

// ---------- generic capture (providers with a host but no confirmed format) ----------
// Reports what the provider sent so a parser can be written from evidence.
async function capture(cap, ctx) {
  const s = cap.http_status;
  if (s >= 500) return httpProblem(cap);
  const base = { captured_kind: null };
  if (isPdf(cap.body)) {
    const pdf = await (ctx.pdf ?? extractPdf)(cap.body);
    if (!pdf.available) return out('pdf_received', ['pdf.text_unavailable:' + pdf.reason], { notes: ['captured_kind:pdf'] });
    const text = (pdf.rows || pdf.text).split('\n').slice(0, 200).map((l) => l.slice(0, 200));
    return out('captured', s === 200 ? [] : ['provider.http_' + s], { notes: ['captured_kind:pdf', 'pages:' + pdf.pages], raw_text: text });
  }
  const j = tryJson(cap.text);
  if (j !== undefined && typeof j === 'object') {
    return out('captured', s === 200 ? [] : ['provider.http_' + s], { notes: ['captured_kind:json'], fields_raw: boundedCopy(j) });
  }
  const lines = htmlToLines(cap.text);
  return out('captured', s === 200 ? [] : ['provider.http_' + s], {
    ...base,
    notes: ['captured_kind:' + (/<html|<body|<div|<table/i.test(cap.text) ? 'html' : 'text')],
    fields_raw: labelPairs(lines),
    raw_text: rawTokens(lines),
  });
}

export const ADAPTERS = {
  telebirr, cbe, cbe_legacy: cbeLegacy, boa, dashen, awash, mpesa, zemen, cbebirr, siinqee, ebirr, zamzam, wegagen, bunna, capture,
};

export async function interpret(adapter, cap, ctx = {}) {
  const fn = ADAPTERS[adapter];
  if (!fn) return out('unexpected', ['adapter.unknown']);
  const res = await fn(cap, ctx);
  // A "notes" array on a bare outcome is folded into parse so the envelope has one place for it.
  if (res.notes && !res.parse) res.parse = { notes: res.notes };
  delete res.notes;
  return res;
}
