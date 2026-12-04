// Shared helpers for every provider adapter. Pure functions, no network.
import { parseAmountSantim } from './receipt.js';

export { parseAmountSantim };

const p2 = (n) => String(n).padStart(2, '0');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// ---------- dates ----------
// Ethiopia is UTC+3 all year. A date with no offset is taken as East Africa Time and
// flagged, so nobody mistakes an assumption for something the provider printed.
function eatIso(y, mo, d, h = 0, mi = 0, s = 0) {
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return null;
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return `${y}-${p2(mo)}-${p2(d)}T${p2(h)}:${p2(mi)}:${p2(s)}+03:00`;
}

function hour24(h, ampm) {
  if (!ampm) return h;
  if (h < 1 || h > 12) return null;
  return (h % 12) + (/pm/i.test(ampm) ? 12 : 0);
}

function build(y, mo, d, h, mi, s, ampm, hasTime, hasSeconds) {
  const hh = hasTime ? hour24(h, ampm) : 0;
  if (hh === null) return null;
  const iso = eatIso(y, mo, d, hh, mi || 0, s || 0);
  if (!iso) return null;
  return { iso, precision: !hasTime ? 'date' : hasSeconds ? 'second' : 'minute', assumed_tz: 'EAT' };
}

// order: 'dmy' or 'mdy' for slash/dash dates that start with the day or month.
// Returns { iso, precision, assumed_tz } or null. A slash date with no order given
// is ambiguous and returns null rather than a guess.
export function parseDate(raw, order) {
  const s = String(raw ?? '').trim();
  if (!s) return null;

  // 2026-05-20 19:29:00 | 2026-05-20T19:29:00.000Z | 2026-05-18 02:41:20 PM | 2026-06-22
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T,]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(AM|PM)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (m) {
    const [y, mo, d] = [m[1], m[2], m[3]].map(Number);
    const hasTime = m[4] !== undefined;
    if (m[8]) {
      const off = m[8].toUpperCase() === 'Z' ? '+00:00' : m[8].replace(/^([+-]\d{2}):?(\d{2})$/, '$1:$2');
      const h = hour24(Number(m[4] ?? 0), m[7]);
      if (h === null) return null;
      const t = Date.parse(`${y}-${p2(mo)}-${p2(d)}T${p2(h)}:${p2(Number(m[5] ?? 0))}:${p2(Number(m[6] ?? 0))}${off}`);
      if (!Number.isFinite(t)) return null;
      return { iso: new Date(t).toISOString(), precision: m[6] !== undefined ? 'second' : 'minute', assumed_tz: null };
    }
    return build(y, mo, d, Number(m[4]), Number(m[5]), Number(m[6]), m[7], hasTime, m[6] !== undefined);
  }

  // Oct 10, 2026, 3:04:05 pm | Jul 9, 2026
  m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?)?$/i);
  if (m) {
    const mo = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1;
    if (!mo) return null;
    return build(Number(m[3]), mo, Number(m[2]), Number(m[4]), Number(m[5]), Number(m[6]), m[7], m[4] !== undefined, m[6] !== undefined);
  }

  // 5/20/2026, 7:29:00 PM | 22/10/2026 | 03-11-2026 18:20:33
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i);
  if (m && (order === 'dmy' || order === 'mdy')) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    const [d, mo] = order === 'dmy' ? [a, b] : [b, a];
    return build(Number(m[3]), mo, d, Number(m[4]), Number(m[5]), Number(m[6]), m[7], m[4] !== undefined, m[6] !== undefined);
  }
  return null;
}

// ---------- money ----------
// Santim from a number, a string such as "1,250.50 ETB", or null. Placeholders ("-", "---", "NULL") are null.
export function santim(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : null;
  const s = String(v).trim();
  if (!s || /^[-–—]+$/.test(s) || /^null$/i.test(s)) return null;
  return parseAmountSantim(s);
}

// ---------- text ----------
// A non-blank string. "-", "---", "NULL" and "Not_required" mean "no value".
export function clean(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : null;
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  if (!s || /^[-–—]+$/.test(s) || /^null$/i.test(s) || s === 'Not_required') return null;
  return s;
}

export function statusFrom(raw) {
  const s = clean(raw);
  if (!s) return { state: 'unknown', raw: null, printed: false };
  let state = 'other';
  if (/^(completed?|success(ful|fully)?|succeeded|ok|paid|transaction is successful)/i.test(s)) state = 'completed';
  else if (/pending|processing|in progress/i.test(s)) state = 'pending';
  else if (/fail|declin|reject|error/i.test(s)) state = 'failed';
  else if (/revers|refund/i.test(s)) state = 'reversed';
  return { state, raw: s, printed: true };
}

// Mask all but the first digit and last 4 (ZamZam). Short numbers are fully starred.
export function maskFirstLast4(v) {
  const s = clean(v)?.replace(/\s+/g, '');
  if (!s) return null;
  if (s.length <= 5) return '*'.repeat(s.length);
  return `${s[0]}${'*'.repeat(s.length - 5)}${s.slice(-4)}`;
}

// ---------- canonical receipt ----------
// Same shape as the Telebirr extractor's output where the two overlap, so checkExpectations
// and the page can treat every provider alike.
export function blankReceipt(provider, format) {
  return {
    provider,
    format,
    reference: null,
    status: { state: 'unknown', raw: null, printed: false },
    transaction_type: null,
    money: {
      settled_amount: null,
      discount_amount: null,
      service_fee: null,
      service_fee_vat: null,
      vat: null,
      stamp_duty: null,
      other_fees: null,
      total_paid: null,
      amount_in_words: null,
      currency: 'ETB',
      unit: 'santim',
    },
    payer: { name: null, account_no: null, phone: null },
    receiver: { name: null, account_no: null, phone: null },
    payment: { mode: null, reason: null, channel: null, branch: null },
    occurred_at: null,
    occurred_at_raw: null,
    occurred_at_precision: null,
    extras: {},
  };
}

export function setDate(r, raw, order, notes) {
  const rawClean = clean(raw);
  r.occurred_at_raw = rawClean;
  if (!rawClean) return;
  const d = parseDate(rawClean, order);
  if (!d) {
    notes?.push('date_not_parsed');
    return;
  }
  r.occurred_at = d.iso;
  r.occurred_at_precision = d.precision;
  if (d.assumed_tz) notes?.push('date_assumed_eat');
  if (d.precision === 'date') notes?.push('date_only');
}

// Settled + fees + VAT + stamp duty + other fees - discount = total paid, when both ends are present.
export function totalsConsistent(money) {
  const { settled_amount: a, total_paid: t } = money;
  if (a == null || t == null) return null;
  const sum =
    a +
    (money.service_fee ?? 0) +
    (money.service_fee_vat ?? 0) +
    (money.vat ?? 0) +
    (money.stamp_duty ?? 0) +
    (money.other_fees ?? 0) -
    (money.discount_amount ?? 0);
  return Math.abs(sum - t) <= 1;
}

const present = (v) => v !== null && v !== undefined && v !== '';

// What was found, what is missing, and whether the totals add up. Core fields only:
// a provider that prints no status is normal, so status is reported separately.
export function parseBlock(r, notes = [], formulaConfirmed = false) {
  const core = {
    reference: r.reference,
    amount: r.money.settled_amount,
    payer: r.payer.name ?? r.payer.account_no ?? r.payer.phone,
    receiver: r.receiver.name ?? r.receiver.account_no ?? r.receiver.phone,
    date: r.occurred_at_raw,
  };
  const keys = Object.keys(core);
  return {
    fields_found: keys.filter((k) => present(core[k])),
    fields_missing: keys.filter((k) => !present(core[k])),
    status_printed: r.status.printed,
    totals_consistent: totalsConsistent(r.money),
    totals_formula_confirmed: formulaConfirmed,
    notes: [...new Set(notes)],
  };
}

// First present value among keys of an object.
export function pick(obj, keys) {
  for (const k of keys) if (obj && present(obj[k])) return obj[k];
  return undefined;
}

// A capped, safe copy of a JSON value for the response (strings cut, depth and size bounded).
export function boundedCopy(v, depth = 0) {
  if (v === null || typeof v !== 'object') return typeof v === 'string' ? v.slice(0, 300) : v;
  if (depth >= 4) return '[nested]';
  if (Array.isArray(v)) return v.slice(0, 30).map((x) => boundedCopy(x, depth + 1));
  const out = {};
  for (const k of Object.keys(v).slice(0, 80)) out[k] = boundedCopy(v[k], depth + 1);
  return out;
}
