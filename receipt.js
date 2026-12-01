// Parse a Telebirr receipt page and evaluate it against what the merchant expected.
// Pure functions only (no network), so they can be tested without internet.
// The parser is label-driven and tolerant, but it was written WITHOUT seeing the real
// page's HTML. Use the app's "Inspect layout" button to check it against reality.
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
function decodeEntities(s) {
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
const LABELS = [
  ['payer_name', /payer\s*name/i],
  ['payer_telebirr_no', /payer\s*tele\s*birr\s*(?:no\b|number)/i],
  ['payer_account_type', /payer\s*account\s*type/i],
  ['credited_party_name', /credited\s*party\s*name/i],
  ['credited_party_account_no', /credited\s*party\s*account\s*(?:no\b|number)/i],
  ['transaction_status', /transaction\s*status/i],
  ['transaction_type', /transaction\s*type/i],
  ['receipt_no', /(?:receipt|invoice)\s*(?:no\b|number)/i],
  ['payment_date', /payment\s*date/i],
  ['settled_amount', /settled\s*amount/i],
  ['discount_amount', /discount\s*amount/i],
  ['service_fee_vat', /service\s*fee\s*vat/i],
  ['service_fee', /service\s*fee/i],
  ['stamp_duty', /stamp\s*duty/i],
  ['total_paid_amount', /total\s*paid\s*amount/i],
  ['amount_in_words', /amount\s*in\s*word/i],
  ['payment_mode', /payment\s*mode/i],
  ['payment_reason', /payment\s*reason/i],
  ['payment_channel', /payment\s*channel/i],
  ['bank_account_number', /bank\s*account\s*number/i],
  ['other', /\bvat\b|\bdiscount\b|\btin\b/i],
];

function splitLabel(token) {
  if (token.length > 90) return null;
  for (const [key, re] of LABELS) {
    const m = token.match(re);
    if (!m) continue;
    // A value counts as inline only when the label is followed by an explicit colon.
    const after = token.slice(m.index + m[0].length);
    const cm = after.match(/^[\s.]*:\s*(.*)$/);
    const inline = cm ? cm[1].trim() : '';
    const head = cm ? token.slice(0, token.length - cm[1].length).trimEnd() : token;
    return { key, inline, head };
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
    const need = labs.filter((l) => !l.inline).length;
    const vals = [];
    let k = j;
    while (k < tokens.length && vals.length < need && !splitLabel(tokens[k])) {
      vals.push(tokens[k]);
      k++;
    }
    let n = 0;
    for (const l of labs) put(l.key, l.inline ? l.inline : vals[n++]);
    i = k > j ? k : j;
  }
  return found;
}

// ---------- masking (so nothing personal leaves the server) ----------
const SAFE_WORDS = /^(completed|successful|success|failed|pending|reversed|birr|etb)$/i;

export function maskValue(s) {
  return String(s).replace(/\p{L}|\p{N}/gu, (ch) => {
    if (/\p{N}/u.test(ch)) return '#';
    return ch !== ch.toLowerCase() && ch === ch.toUpperCase() ? 'X' : 'x';
  });
}

export function maskTokensForInspect(tokens, max = 150) {
  return tokens.slice(0, max).map((t) => {
    const s = t.length > 90 ? t.slice(0, 90) : t;
    const l = splitLabel(s);
    if (l) return l.inline ? l.head + ' ' + maskValue(l.inline) : s;
    return SAFE_WORDS.test(s) ? s : maskValue(s);
  });
}

export function maskName(name) {
  if (!name) return null;
  return String(name)
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => (p.match(/\p{L}/u)?.[0] ?? '*') + '***')
    .join(' ');
}

export function maskRef(ref) {
  const s = String(ref);
  return s.length <= 4 ? '****' : s.slice(0, 2) + '*'.repeat(s.length - 3) + s.slice(-1);
}

function maskAccount(acc) {
  const t = trailingDigits(acc);
  return t ? '****' + t.slice(-2) : null;
}

function safeShow(value, re) {
  if (value == null) return null;
  const s = String(value).slice(0, 40);
  return re.test(s) ? s : maskValue(s);
}

// ---------- matching ----------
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

// ---------- evaluation ----------
const REQUIRED_FIELDS = ['receipt_no', 'transaction_status', 'settled_amount', 'credited_party_name', 'payment_date'];

export function evaluateReceipt(html, no, expect) {
  const tokens = htmlToTokens(html);
  const found = parseTokens(tokens);
  const eqi = (a, b) => String(a).toUpperCase() === String(b).toUpperCase();

  const parse = {
    fields_found: REQUIRED_FIELDS.filter((k) => found[k] !== undefined),
    fields_missing: REQUIRED_FIELDS.filter((k) => found[k] === undefined),
  };

  const checks = [];
  const add = (name, result, reason, extra = {}) =>
    checks.push({ name, result, ...(reason ? { reason } : {}), ...extra });

  const referenceOk = (found.receipt_no && eqi(found.receipt_no, no)) || tokens.some((t) => eqi(t, no));
  if (!referenceOk) {
    add('receipt_exists', 'failed', found.receipt_no ? 'receipt.reference_mismatch' : 'receipt.unreadable');
    for (const n of ['status_completed', 'amount_match', 'receiver_match']) add(n, 'not_evaluated', 'skipped');
  } else {
    add('receipt_exists', 'passed');

    const status = found.transaction_status;
    if (!status) add('status_completed', 'failed', 'receipt.unreadable');
    else if (/^(completed|success)/i.test(status)) add('status_completed', 'passed');
    else add('status_completed', 'failed', 'status.not_completed');

    const actual = parseAmountSantim(found.settled_amount);
    if (actual == null) add('amount_match', 'failed', 'receipt.unreadable', { expected: expect.amount_santim, actual: null });
    else {
      const ok = Math.abs(actual - expect.amount_santim) <= expect.tolerance_santim;
      add('amount_match', ok ? 'passed' : 'failed', ok ? null : 'amount.mismatch', {
        expected: expect.amount_santim,
        actual,
      });
    }

    const parts = [];
    if (expect.receiver) parts.push(found.credited_party_name ? matchName(expect.receiver, found.credited_party_name) : 'unreadable');
    if (expect.account) parts.push(found.credited_party_account_no ? matchAccount(expect.account, found.credited_party_account_no) : 'unreadable');
    if (parts.includes('unreadable')) add('receiver_match', 'failed', 'receipt.unreadable');
    else if (parts.includes('failed')) add('receiver_match', 'failed', 'receiver.mismatch');
    else if (parts.includes('review')) add('receiver_match', 'review', 'receiver.review');
    else add('receiver_match', 'passed');
  }
  add('fresh', 'not_evaluated', 'date_format_unconfirmed');
  add('not_reversed', 'not_evaluated');

  const state = found.transaction_status
    ? /^(completed|success)/i.test(found.transaction_status)
      ? 'completed'
      : 'other'
    : 'unknown';
  const receipt = {
    provider: 'telebirr',
    format: 'telebirr-html',
    reference: maskRef(no),
    status: { state, raw: safeShow(found.transaction_status, SAFE_WORDS) },
    money: {
      settled_amount: parseAmountSantim(found.settled_amount),
      total_paid: parseAmountSantim(found.total_paid_amount),
      currency: 'ETB',
      unit: 'santim',
    },
    receiver: {
      name_masked: maskName(found.credited_party_name),
      account_masked: maskAccount(found.credited_party_account_no),
    },
    occurred_at_raw: safeShow(found.payment_date, /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}[\d\s:APMapm.]*$/),
  };

  return { checks, receipt, parse };
}

// Confirmed only if every requested check passed. Skipped checks do not block.
export function finalise(checks) {
  const reasons = [...new Set(checks.filter((c) => c.reason && c.result !== 'not_evaluated' && c.result !== 'passed').map((c) => c.reason))];
  let verdict = 'confirmed';
  if (checks.some((c) => c.result === 'failed')) verdict = 'not_confirmed';
  else if (checks.some((c) => c.result === 'review')) verdict = 'requires_review';
  return { verdict, reason_codes: reasons };
}
