// Extract the full details from a Telebirr receipt page.
// Pure functions only (no network), so they can be tested without internet.
// The parser is label-driven and tolerant. If a field comes back null, look at
// raw_text in the /receipt response: it shows exactly what the page contained.
import { createHash } from 'node:crypto';

export const RECEIPT_HOST = 'transactioninfo.ethiotelecom.et';
const ID_RE = /^[A-Za-z0-9]{6,20}$/;

// Accepts a receipt number or a full receipt link. Returns the id, or null if unusable.
export function normaliseReceiptNo(input) {
  const raw = String(input ?? '').trim();
  let id = raw;
  if (/^https?:\/\//i.test(raw)) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      return null;
    }
    if (u.protocol !== 'https:' || u.hostname !== RECEIPT_HOST || u.port) return null;
    const m = u.pathname.match(/^\/receipt\/([^/]+)\/?$/);
    if (!m) return null;
    id = m[1];
  }
  return ID_RE.test(id) ? id : null;
}

// ---------- HTML to text tokens ----------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(cp);
      } catch {
        return ' ';
      }
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

export function htmlToTokens(html) {
  const text = String(html)
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '\n')
    .replace(/<!--[\s\S]*?-->/g, '\n')
    .replace(/<[^>]+>/g, '\n');
  return decodeEntities(text)
    .split('\n')
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

// A hash of the page's tag sequence. If Telebirr changes the layout, this changes.
export function shapeFingerprint(html) {
  const tags = [...String(html).matchAll(/<\/?([a-z][a-z0-9-]*)/gi)].map((m) => m[0].toLowerCase());
  return 'sha256:' + createHash('sha256').update(tags.join('')).digest('hex').slice(0, 12);
}

// ---------- labels ----------
// Order matters: more specific patterns first. Bilingual labels such as
// "<Amharic>/Payer Name" still match because we search inside the token.
const NO = '(?:no\\b|number)';
const LABELS = [
  ['payer_name', /payer\s*name/i],
  ['payer_telebirr_no', new RegExp('payer\\s*tele\\s*birr\\s*' + NO, 'i')],
  ['payer_account_type', /payer\s*account\s*type/i],
  ['credited_party_name', /credited\s*party\s*name|credited\s*name|(?:receiver|recipient|beneficiary)\s*name/i],
  ['credited_party_account_no', new RegExp('credited\\s*party\\s*account\\s*' + NO + '|(?:receiver|recipient|beneficiary)\\s*(?:account|phone|tele\\s*birr)\\s*' + NO, 'i')],
  ['transaction_status', /transaction\s*status/i],
  ['transaction_type', /transaction\s*type/i],
  ['receipt_no', new RegExp('(?:receipt|invoice)\\s*' + NO, 'i')],
  ['payment_date', /payment\s*date/i],
  ['settled_amount', /settled\s*amount/i],
  ['discount_amount', /discount\s*amount/i],
  ['service_fee_vat', /service\s*fee\s*vat/i],
  ['service_fee', /service\s*fee/i],
  ['stamp_duty', /stamp\s*duty/i],
  ['total_paid_amount', /total\s*paid\s*amount/i],
  ['amount_in_words', /(?:total\s*)?amount\s*in\s*words?/i],
  ['payment_mode', /payment\s*mode/i],
  ['payment_reason', /payment\s*reason/i],
  ['payment_channel', /payment\s*channel/i],
  ['bank_account_number', /bank\s*account\s*number/i],
  ['payer_tin_no', /payer\s*tin\s*no/i],
  ['payer_vat_reg_date', /የከፋይ.*vat\s*reg\.?\s*date/i],
  ['payer_vat_reg_no', /የከፋይ.*vat\s*reg\.?\s*no/i],
  ['issuer_tin_no', /^tin\s*no/i],
  ['issuer_vat_reg_date', /^vat\s*reg\.?\s*date/i],
  ['issuer_vat_reg_no', /^vat\s*reg\.?\s*no/i],
  ['other', /\bvat\b|\bdiscount\b|\btin\b/i],
];

function splitLabel(token) {
  if (token.length > 90) return null;
  for (const [key, re] of LABELS) {
    const m = token.match(re);
    if (!m) continue;
    // A label starts the cell or follows the "/" between the Amharic and English text.
    // This stops a value that merely contains label words (a name, a reason) being
    // mistaken for a label.
    const prefix = token.slice(0, m.index).trimEnd();
    if (prefix && !prefix.endsWith('/')) continue;
    // A value counts as inline only when the label is followed by an explicit colon.
    const after = token.slice(m.index + m[0].length);
    const cm = after.match(/^[\s.]*:\s*(.*)$/);
    return { key, inline: cm ? cm[1].trim() : '' };
  }
  return null;
}

// Handles three layouts:
//   label, value, label, value ...        (pairs)
//   label1, label2, label3, v1, v2, v3    (header row, then value row)
//   "Label: value"                        (inline)
export function parseTokens(tokens) {
  const found = {};
  const put = (k, v) => {
    if (v && found[k] === undefined) found[k] = v;
  };
  let i = 0;
  while (i < tokens.length) {
    const labs = [];
    let j = i;
    while (j < tokens.length) {
      const l = splitLabel(tokens[j]);
      if (!l) break;
      labs.push(l);
      j++;
    }
    if (!labs.length) {
      i++;
      continue;
    }
    const pending = labs.filter((l) => !l.inline);
    const vals = [];
    let k = j;
    while (k < tokens.length && vals.length < pending.length && !splitLabel(tokens[k])) {
      vals.push(tokens[k]);
      k++;
    }
    for (const l of labs) if (l.inline) put(l.key, l.inline);
    // The page leaves empty cells out entirely. With fewer values than labels, the
    // values belong to the LAST labels in the run, so align them from the right.
    const offset = pending.length - vals.length;
    pending.forEach((l, n) => {
      if (n >= offset) put(l.key, vals[n - offset]);
    });
    i = k > j ? k : j;
  }
  return found;
}

// ---------- number, date and name helpers ----------
// Telebirr prints day-month-year, 24-hour, in local time. Ethiopia is UTC+3 all year.
export function parseReceiptDate(raw) {
  const m = String(raw ?? '').match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/);
  if (!m) return null;
  const [d, mo, y, h, mi, sec] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || sec > 59) return null;
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${y}-${p(mo)}-${p(d)}T${p(h)}:${p(mi)}:${p(sec)}+03:00`;
}

export function parseAmountSantim(s) {
  if (s == null) return null;
  const m = String(s).replace(/\s/g, '').match(/-?\d[\d,]*(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0].replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

function nameTokens(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFKC')
    .split(/[^\p{L}\p{N}*]+/u)
    .filter(Boolean);
}

// Every expected name part must appear in the receipt name. A part ending in "*"
// on the receipt (masked tail) matches by prefix.
export function matchName(expected, actual) {
  const e = nameTokens(expected);
  const a = nameTokens(actual);
  if (!e.length || !a.length) return 'failed';
  const hit = (et) =>
    a.some((at) => {
      if (at === et) return true;
      if (at.includes('*')) {
        const prefix = at.split('*')[0];
        return prefix.length > 0 && et.startsWith(prefix);
      }
      return false;
    });
  const score = e.filter(hit).length / e.length;
  if (score === 1) return e.length >= 2 ? 'passed' : 'review';
  return score >= 0.5 ? 'review' : 'failed';
}

function trailingDigits(s) {
  return (String(s ?? '').match(/(\d+)\D*$/) || [])[1] ?? '';
}

// Compares the end of the account or phone number. Providers mask the middle,
// so we compare only the trailing digits that both sides show.
export function matchAccount(expected, actual) {
  const e = String(expected ?? '').replace(/\D/g, '');
  const a = trailingDigits(actual);
  const t = Math.min(e.length, a.length, 4);
  if (t < 2) return 'review';
  if (e.slice(-t) !== a.slice(-t)) return 'failed';
  return t >= 4 ? 'passed' : 'review';
}

// ---------- extraction: the product's core output ----------
const REQUIRED_FIELDS = ['receipt_no', 'transaction_status', 'settled_amount', 'credited_party_name', 'payment_date'];

function totalsConsistent(money) {
  const settled = money('settled_amount');
  const total = money('total_paid_amount');
  if (settled == null || total == null) return null;
  const sum =
    settled + (money('service_fee') ?? 0) + (money('service_fee_vat') ?? 0) + (money('stamp_duty') ?? 0) - (money('discount_amount') ?? 0);
  return Math.abs(sum - total) <= 1;
}

export function extractReceipt(html, no) {
  const tokens = htmlToTokens(html);
  const f = parseTokens(tokens);
  const eqi = (a, b) => String(a).toUpperCase() === String(b).toUpperCase();
  const receiptFound = Boolean((f.receipt_no && eqi(f.receipt_no, no)) || tokens.some((t) => eqi(t, no)));
  const money = (k) => parseAmountSantim(f[k]);
  const statusRaw = f.transaction_status ?? null;
  const state = statusRaw ? (/^(completed|success)/i.test(statusRaw) ? 'completed' : 'other') : 'unknown';

  return {
    receipt_found: receiptFound,
    reason_codes: receiptFound ? [] : [f.receipt_no ? 'receipt.reference_mismatch' : 'receipt.unreadable'],
    receipt: {
      provider: 'telebirr',
      format: 'telebirr-html',
      reference: f.receipt_no ?? null,
      status: { state, raw: statusRaw },
      transaction_type: f.transaction_type ?? null,
      money: {
        settled_amount: money('settled_amount'),
        discount_amount: money('discount_amount'),
        service_fee: money('service_fee'),
        service_fee_vat: money('service_fee_vat'),
        stamp_duty: money('stamp_duty'),
        total_paid: money('total_paid_amount'),
        amount_in_words: f.amount_in_words ?? null,
        currency: 'ETB',
        unit: 'santim',
      },
      payer: {
        name: f.payer_name ?? null,
        telebirr_no: f.payer_telebirr_no ?? null,
        account_type: f.payer_account_type ?? null,
        tin_no: f.payer_tin_no ?? null,
        vat_reg_no: f.payer_vat_reg_no ?? null,
        vat_reg_date: f.payer_vat_reg_date ?? null,
      },
      issuer: {
        tin_no: f.issuer_tin_no ?? null,
        vat_reg_no: f.issuer_vat_reg_no ?? null,
        vat_reg_date: f.issuer_vat_reg_date ?? null,
      },
      receiver: {
        name: f.credited_party_name ?? null,
        account_no: f.credited_party_account_no ?? null,
        bank_account_number: f.bank_account_number ?? null,
      },
      payment: {
        mode: f.payment_mode ?? null,
        reason: f.payment_reason ?? null,
        channel: f.payment_channel ?? null,
      },
      occurred_at: parseReceiptDate(f.payment_date),
      occurred_at_raw: f.payment_date ?? null,
    },
    fields_raw: f,
    parse: {
      fields_found: REQUIRED_FIELDS.filter((k) => f[k] !== undefined),
      fields_missing: REQUIRED_FIELDS.filter((k) => f[k] === undefined),
      // settled + fees + VAT + stamp duty - discount should equal the total paid.
      totals_consistent: totalsConsistent(money),
    },
    tokens,
  };
}

// ---------- optional: compare an extracted receipt with an expectation ----------
export function checkExpectations(x, expect, now = Date.now()) {
  const r = x.receipt;
  const checks = [];
  const add = (name, result, reason, extra = {}) =>
    checks.push({ name, result, ...(reason ? { reason } : {}), ...extra });

  if (!x.receipt_found) {
    add('receipt_exists', 'failed', x.reason_codes[0]);
    for (const n of ['status_completed', 'amount_match', 'receiver_match']) add(n, 'not_evaluated', 'skipped');
  } else {
    add('receipt_exists', 'passed');

    if (!r.status.raw && r.status.printed === false) add('status_completed', 'review', 'status.not_printed');
    else if (!r.status.raw) add('status_completed', 'failed', 'receipt.unreadable');
    else if (r.status.state === 'completed') add('status_completed', 'passed');
    else add('status_completed', 'failed', 'status.not_completed');

    const actual = r.money.settled_amount;
    if (actual == null) add('amount_match', 'failed', 'receipt.unreadable', { expected: expect.amount_santim, actual: null });
    else {
      const ok = Math.abs(actual - expect.amount_santim) <= expect.tolerance_santim;
      add('amount_match', ok ? 'passed' : 'failed', ok ? null : 'amount.mismatch', {
        expected: expect.amount_santim,
        actual,
      });
    }

    const parts = [];
    if (expect.receiver) parts.push(r.receiver.name ? matchName(expect.receiver, r.receiver.name) : 'unreadable');
    if (expect.account) parts.push(r.receiver.account_no ? matchAccount(expect.account, r.receiver.account_no) : 'unreadable');
    if (parts.includes('unreadable')) add('receiver_match', 'failed', 'receipt.unreadable');
    else if (parts.includes('failed')) add('receiver_match', 'failed', 'receiver.mismatch');
    else if (parts.includes('review')) add('receiver_match', 'review', 'receiver.review');
    else add('receiver_match', 'passed');
  }
  if (expect.max_age_minutes > 0 && x.receipt_found) {
    if (!r.occurred_at) add('fresh', 'failed', 'receipt.unreadable');
    else {
      const age = (now - Date.parse(r.occurred_at)) / 60000;
      const ok = age >= -5 && age <= expect.max_age_minutes;
      add('fresh', ok ? 'passed' : 'failed', ok ? null : 'receipt.too_old', {
        max_age_minutes: expect.max_age_minutes,
        age_minutes: Math.round(age),
      });
    }
  } else add('fresh', 'not_evaluated', 'not_requested');
  add('not_reversed', 'not_evaluated');
  return checks;
}

// Confirmed only if every evaluated check passed. Skipped checks do not block.
export function finalise(checks) {
  const reasons = [...new Set(checks.filter((c) => c.reason && c.result !== 'not_evaluated' && c.result !== 'passed').map((c) => c.reason))];
  let verdict = 'confirmed';
  if (checks.some((c) => c.result === 'failed')) verdict = 'not_confirmed';
  else if (checks.some((c) => c.result === 'review')) verdict = 'requires_review';
  return { verdict, reason_codes: reasons };
}
