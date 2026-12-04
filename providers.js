// Provider registry. Pure: no network, no clock. Each provider declares what it needs as input,
// which exact hosts it may reach, how input becomes one fixed request, and (where Cheki's research
// recorded one) what an unknown reference should look like, so a probe can test a provider without
// a real receipt. Hosts and formats come from Cheki's manifest and the spec's coverage plan: they
// are secondary sources until this relay has seen them answer.
import { normaliseReceiptNo, RECEIPT_HOST } from './receipt.js';

const str = (v) => String(v ?? '').trim();
const bad = (error, hint) => ({ ok: false, error, hint });
const good = (o) => ({ ok: true, ...o });

// undefined: not a link. null: a link that does not parse. URL otherwise.
function asLink(raw) {
  if (!/^https?:\/\//i.test(raw)) return undefined;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

// https only, no credentials, and the port must be the one this host is allowed on.
function linkOk(u, host, port = '') {
  return Boolean(u) && u.protocol === 'https:' && !u.username && !u.password && u.hostname === host && u.port === port;
}

export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const TENANTS = new Set(['nib', 'wegagen', 'ahadu', 'kaafimf', 'coop', 'siinqee']);

const CBE_HEADERS = (env) => ({
  // The CBE receipt web app's own headers (from Cheki's manifest). Without them the API answers 400.
  'user-agent': BROWSER_UA,
  'x-app-id': env.CBE_APP_ID || 'd1292e42-7400-49de-a2d3-9731caa4c819',
  'x-app-version': env.CBE_APP_VERSION || '0a01980b-9859-1369-8198-59f403820000',
  origin: 'https://mbreciept.cbe.com.et',
  referer: 'https://mbreciept.cbe.com.et/',
  accept: 'application/json',
});

function normalisePhone(input) {
  const digits = str(input).replace(/[\s()+-]/g, '');
  if (!/^\d+$/.test(digits)) return null;
  let local;
  if (digits.length === 12 && digits.startsWith('251')) local = digits.slice(3);
  else if (digits.length === 10 && digits.startsWith('0')) local = digits.slice(1);
  else if (digits.length === 9) local = digits;
  return local && /^[79]\d{8}$/.test(local) ? `251${local}` : null;
}

function bunnaToken(raw) {
  let t = raw;
  const u = asLink(raw);
  if (u === null) return null;
  if (u) {
    if (!linkOk(u, 'online.bunnabanksc.com')) return null;
    t = u.hash.replace(/^#\/?/, '').replace(/^(receipt-v2|receipt)\//, '');
  }
  try {
    t = decodeURIComponent(t);
  } catch {
    return null;
  }
  t = t.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(t)) return null;
  while (t.length % 4) t += '=';
  const bytes = Buffer.from(t, 'base64').length;
  return bytes >= 16 && bytes <= 256 ? t : null;
}

// ---------- the registry ----------
export const PROVIDERS = {
  telebirr: {
    name: 'Telebirr', adapter: 'telebirr', kind: 'html', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: [RECEIPT_HOST], roots: [`https://${RECEIPT_HOST}/`],
    inputs: [{ name: 'receipt', label: 'Receipt number or link', example: 'DET0SAMPLE' }],
    notes: 'HTML. Seen on one real receipt type (send money). Other layouts unconfirmed.',
    resolve(i) {
      const no = normaliseReceiptNo(i.receipt);
      if (!no) return bad('invalid_receipt', 'Use the transaction number or the transactioninfo.ethiotelecom.et link.');
      return good({ format: 'telebirr-html', ref: no, url: `https://${RECEIPT_HOST}/receipt/${encodeURIComponent(no)}`, ctx: { ref: no } });
    },
    probe: { input: { receipt: 'DET0CHEKI0' }, expect: {} },
  },

  cbe: {
    name: 'CBE (receipt ID)', adapter: 'cbe', kind: 'json', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['mb.cbe.com.et', 'mbreciept.cbe.com.et'], roots: ['https://mb.cbe.com.et/', 'https://mbreciept.cbe.com.et/'],
    inputs: [{ name: 'receipt', label: 'Receipt ID or mbreciept.cbe.com.et link', example: 'fHCxExampleRcpt01' }],
    notes: 'JSON API behind the receipt page. Needs the CBE web app headers (override with CBE_APP_ID and CBE_APP_VERSION).',
    resolve(i, env = {}) {
      let id = str(i.receipt);
      const u = asLink(id);
      if (u === null) return bad('invalid_link');
      if (u) {
        if (!(linkOk(u, 'mbreciept.cbe.com.et') || linkOk(u, 'mb.cbe.com.et'))) return bad('host_not_allowed', 'Use an mbreciept.cbe.com.et link.');
        id = u.pathname.split('/').filter(Boolean).pop() ?? '';
      }
      if (/^FT[A-Za-z0-9]{8,12}$/i.test(id)) {
        return bad('wrong_identifier', 'That is an FT reference. Use "CBE (FT reference, older)" with the last 8 digits of the receiving account.');
      }
      if (!/^(?:v\d{1,2}-)?[A-Za-z0-9]{10,64}$/.test(id)) return bad('invalid_receipt', 'A CBE receipt ID is the last part of the receipt link.');
      return good({
        format: 'cbe-receipt-id', ref: id,
        url: `https://mb.cbe.com.et/api/v1/transactions/public/transaction-detail/${encodeURIComponent(id)}`,
        headers: CBE_HEADERS(env), ctx: { ref: id },
      });
    },
    probe: { input: { receipt: 'chekiprobe000' }, expect: { status: 500, contentType: 'json', bodyIncludes: ['Invalid or tampered legacy token'] } },
  },

  cbe_legacy: {
    name: 'CBE (FT reference, older)', adapter: 'cbe_legacy', kind: 'pdf', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['apps.cbe.com.et:100'], roots: ['https://apps.cbe.com.et:100/'],
    inputs: [
      { name: 'receipt', label: 'FT reference', example: 'FT26SAMPLE01' },
      { name: 'account', label: 'Receiving account (last 8 digits used)', example: '1000000006171' },
    ],
    notes: 'PDF. Often unreachable (Cheki saw it down). Needs a PDF reader: see the README.',
    resolve(i) {
      const ref = str(i.receipt).toUpperCase().replace(/[\s-]/g, '');
      const acct = str(i.account).replace(/\D/g, '');
      if (!/^FT[A-Z0-9]{10}$/.test(ref)) return bad('invalid_receipt', 'An FT reference is FT plus 10 letters or digits.');
      if (acct.length < 8) return bad('account_required', 'Give the receiving account (at least its last 8 digits).');
      return good({ format: 'cbe-ft-pdf', ref, url: `https://apps.cbe.com.et:100/?id=${ref}${acct.slice(-8)}`, binary: true, timeout_ms: 30_000, ctx: { ref } });
    },
    probe: { input: { receipt: 'FT00CHEKI000', account: '00000000' }, expect: { status: 404, bodyIncludes: ['You Are Not Allowed to See This Data'] } },
  },

  boa: {
    name: 'Bank of Abyssinia', adapter: 'boa', kind: 'json', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['cs.bankofabyssinia.com'], roots: ['https://cs.bankofabyssinia.com/'],
    inputs: [
      { name: 'receipt', label: 'Reference, or slip link', example: 'FT25SAMPLE06' },
      { name: 'account', label: 'Last 5 digits of an account on the receipt', example: '12345' },
    ],
    notes: 'JSON. A reference alone does not resolve: it needs 5 account digits (a slip link already carries them).',
    resolve(i) {
      const raw = str(i.receipt);
      const u = asLink(raw);
      let id;
      if (u === null) return bad('invalid_link');
      if (u) {
        if (!linkOk(u, 'cs.bankofabyssinia.com')) return bad('host_not_allowed', 'Use a cs.bankofabyssinia.com slip link.');
        id = str(u.searchParams.get('trx'));
        if (!/^[A-Za-z0-9]{10,32}$/.test(id)) return bad('invalid_link', 'A slip link looks like cs.bankofabyssinia.com/slip/?trx=...');
      } else {
        const ref = raw.toUpperCase().replace(/[\s-]/g, '');
        const acct = str(i.account).replace(/\D/g, '').slice(-5);
        if (!/^[A-Z0-9]{8,24}$/.test(ref)) return bad('invalid_receipt');
        if (acct.length !== 5) return bad('account_required', 'Give 5 digits of an account on the receipt.');
        id = ref + acct;
      }
      return good({ format: 'boa-slip-json', ref: id, url: `https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/?id=${encodeURIComponent(id)}`, ctx: { ref: id } });
    },
    probe: { input: { receipt: 'FT00000CHEKI', account: '00000' }, expect: { status: 200, contentType: 'json', bodyIncludes: ['Invalid reference number'] } },
  },

  dashen: {
    name: 'Dashen Bank', adapter: 'dashen', kind: 'html', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['receipts.dashenbanksc.com'], roots: ['https://receipts.dashenbanksc.com/'],
    inputs: [{ name: 'receipt', label: 'FT Ref (16 letters and digits)', example: 'B22WDTI00SAMPLE1' }],
    notes: 'HTML. Use the FT Ref, not the longer Transaction Ref.',
    resolve(i) {
      let ref = str(i.receipt);
      const u = asLink(ref);
      if (u === null) return bad('invalid_link');
      if (u) {
        const m = linkOk(u, 'receipts.dashenbanksc.com') && u.pathname.match(/^\/receipt\/([^/]+)\/?$/);
        if (!m) return bad('invalid_link', 'Use a receipts.dashenbanksc.com/receipt/... link.');
        ref = m[1];
      }
      ref = ref.toUpperCase();
      if (!/^[A-Z0-9]{16}$/.test(ref)) return bad('invalid_receipt', 'A Dashen FT Ref is 16 letters and digits.');
      return good({ format: 'dashen-html', ref, url: `https://receipts.dashenbanksc.com/receipt/${ref}`, ctx: { ref } });
    },
    probe: { input: { receipt: 'CHEKIPROBE000000' }, expect: { status: 400, contentType: 'json', bodyIncludes: ['Transaction not found'] } },
  },

  awash: {
    name: 'Awash Bank', adapter: 'awash', kind: 'html', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['awashpay.awashbank.com:8225'], roots: ['https://awashpay.awashbank.com:8225/'],
    inputs: [{ name: 'receipt', label: 'Share link from the SMS', example: 'https://awashpay.awashbank.com:8225/-2KDL95XE81-4U0000' }],
    notes: 'HTML, port 8225, several layouts by transaction type. The numeric Transaction ID on the app receipt is not the link token.',
    resolve(i) {
      let token = str(i.receipt);
      const u = asLink(token);
      if (u === null) return bad('invalid_link');
      if (u) {
        if (!linkOk(u, 'awashpay.awashbank.com', '8225') || !u.pathname.startsWith('/-')) return bad('invalid_link', 'Use the awashpay.awashbank.com:8225/-... link.');
        token = u.pathname.slice(2);
      }
      if (!/^[A-Za-z0-9-]{6,48}$/.test(token)) return bad('invalid_receipt');
      return good({ format: 'awash-html', ref: token, url: `https://awashpay.awashbank.com:8225/-${encodeURIComponent(token)}`, ctx: { ref: token } });
    },
    probe: { input: { receipt: 'CHEKIPROBE-000000' }, expect: { status: 200, contentType: 'text/html', bodyIncludes: ['Receipt not found'] } },
  },

  mpesa: {
    name: 'M-Pesa Ethiopia', adapter: 'mpesa', kind: 'pdf_json', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['m-pesabusiness.safaricom.et'], roots: ['https://m-pesabusiness.safaricom.et/'],
    inputs: [{ name: 'receipt', label: 'Transaction number', example: 'SE12345678' }],
    notes: 'Geo-restricted outside Ethiopia, which is the point of this relay. The envelope shape is inferred, not seen on a real receipt. Needs a PDF reader.',
    resolve(i) {
      const ref = str(i.receipt).toUpperCase().replace(/[\s-]/g, '');
      if (!/^[A-Z0-9]{6,20}$/.test(ref)) return bad('invalid_receipt', 'Use the M-Pesa transaction number.');
      return good({
        format: 'mpesa-getreceipt', ref, url: `https://m-pesabusiness.safaricom.et/api/receipt/getReceipt?trxNo=${encodeURIComponent(ref)}`,
        headers: { accept: 'application/json, text/plain, */*', referer: 'https://m-pesabusiness.safaricom.et/' }, max_bytes: 3 * 1024 * 1024, ctx: { ref },
      });
    },
    probe: { input: { receipt: 'SE0CHEKI00' }, expect: {} },
  },

  zemen: {
    name: 'Zemen Bank', adapter: 'zemen', kind: 'pdf', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['share.zemenbank.com'], roots: ['https://share.zemenbank.com/'],
    inputs: [{ name: 'receipt', label: 'Share link or 24-character token', example: 'https://share.zemenbank.com/rt/XXXXXXXXXXXXXXXXXXXXXXXX/pdf' }],
    notes: 'PDF. Layout unconfirmed against a real receipt. Needs a PDF reader.',
    resolve(i) {
      let token = str(i.receipt);
      const u = asLink(token);
      if (u === null) return bad('invalid_link');
      if (u) {
        const m = linkOk(u, 'share.zemenbank.com') && u.pathname.match(/^\/rt\/([^/]+)(?:\/pdf)?\/?$/);
        if (!m) return bad('invalid_link', 'Use a share.zemenbank.com/rt/... link.');
        token = m[1];
      }
      if (!/^[A-Za-z0-9]{10,40}$/.test(token)) return bad('invalid_receipt');
      return good({ format: 'zemen-share-pdf', ref: token, url: `https://share.zemenbank.com/rt/${encodeURIComponent(token)}/pdf`, binary: true, ctx: { ref: token } });
    },
    probe: { input: { receipt: 'CHEKIPROBE000000' }, expect: { status: 404, contentType: 'json', bodyIncludes: ['Transaction not found.'] } },
  },

  cbebirr: {
    name: 'CBE Birr', adapter: 'cbebirr', kind: 'pdf', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['cbepay1.cbe.com.et', 'cbepay2.cbe.com.et'], roots: ['https://cbepay1.cbe.com.et/', 'https://cbepay2.cbe.com.et/'],
    inputs: [
      { name: 'receipt', label: 'Receipt number (TID), or the full receipt link', example: 'DTS41AB2C90' },
      { name: 'phone', label: "Payer's phone (not needed with a full link)", example: '0911000000' },
    ],
    notes: 'PDF. A wrong TID/phone pair returns an empty page, never an error. Needs a PDF reader.',
    resolve(i) {
      let tid = str(i.receipt);
      let ph = normalisePhone(i.phone);
      const u = asLink(tid);
      if (u === null) return bad('invalid_link');
      if (u) {
        if (!(linkOk(u, 'cbepay1.cbe.com.et') || linkOk(u, 'cbepay2.cbe.com.et')) || u.pathname !== '/aureceipt') return bad('invalid_link', 'Use the cbepay1.cbe.com.et/aureceipt?TID=...&PH=... link.');
        tid = str(u.searchParams.get('TID'));
        ph = normalisePhone(u.searchParams.get('PH'));
      }
      tid = tid.toUpperCase();
      if (!/^[A-Z0-9]{10,11}$/.test(tid)) return bad('invalid_receipt', 'A CBE Birr receipt number is 10 or 11 letters and digits.');
      if (!ph) return bad('phone_required', "Give the payer's CBE Birr phone, for example 09XXXXXXXX.");
      return good({ format: 'cbebirr-aureceipt', ref: tid, url: `https://cbepay1.cbe.com.et/aureceipt?TID=${encodeURIComponent(tid)}&PH=${ph}`, binary: true, ctx: { ref: tid } });
    },
    probe: { input: { receipt: 'CHEKIPROBE', phone: '251900000000' }, expect: { status: 200, contentType: 'text/html', bodyIncludes: ['Auto Receipt', 'ReportViewer'] } },
  },

  siinqee: {
    name: 'Siinqee Bank', adapter: 'siinqee', kind: 'html', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['receipts.siinqeebank.com:871'], roots: [], needs_confirm: true,
    inputs: [{ name: 'receipt', label: 'Receipt link, or the reference after "Ref:" (case matters)', example: 'SYN000a000000001' }],
    notes: 'A receipt link opens about five times in total, failures included. One request, never retried, and only with confirm_limited_views. Never probed.',
    resolve(i) {
      let ref = str(i.receipt);
      const u = asLink(ref);
      if (u === null) return bad('invalid_link');
      if (u) {
        const m = linkOk(u, 'receipts.siinqeebank.com', '871') && u.pathname.match(/^\/generate\/([^/]+)\/?$/);
        if (!m) return bad('invalid_link', 'Use the receipts.siinqeebank.com:871/generate/... link.');
        ref = m[1];
      }
      if (!/^[0-9A-Z]{3}[0-9A-Za-z]{4}\d{9}$/.test(ref)) return bad('invalid_receipt', 'A Siinqee reference is 16 characters and case-sensitive.');
      if (i.confirm_limited_views !== true) {
        return bad('needs_confirmation', 'This receipt link allows about five views in total. Send confirm_limited_views: true to use one.');
      }
      return good({ format: 'siinqee-html', ref, url: `https://receipts.siinqeebank.com:871/generate/${ref}`, binary: true, ctx: { ref } });
    },
    probe: null,
  },

  ebirr: {
    name: 'eBirr (Nib, Wegagen, Ahadu, KAAFI, Coop)', adapter: 'ebirr', kind: 'html', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['receipt.ebirr.com'], roots: ['https://receipt.ebirr.com/'],
    inputs: [{ name: 'receipt', label: 'Receipt link, or tenant/token', example: 'https://receipt.ebirr.com/nib/XXXXXXXXXXXX' }],
    notes: 'HTML. An unknown token still answers 200 with a "Not Found Page". Layouts per bank unconfirmed.',
    resolve(i) {
      const raw = str(i.receipt);
      let tenant;
      let token;
      const u = asLink(raw);
      if (u === null) return bad('invalid_link');
      if (u) {
        const m = linkOk(u, 'receipt.ebirr.com') && u.pathname.match(/^\/([^/]+)\/([^/]+)\/?$/);
        if (!m) return bad('invalid_link', 'Use a receipt.ebirr.com/{bank}/{token} link.');
        [tenant, token] = [m[1], m[2]];
      } else {
        const m = raw.match(/^([A-Za-z0-9]+)\/([A-Za-z0-9_-]+)$/);
        if (!m) return bad('invalid_receipt', 'Use the link, or bank/token such as nib/abc123.');
        [tenant, token] = [m[1], m[2]];
      }
      tenant = tenant.toLowerCase();
      if (!TENANTS.has(tenant)) return bad('unknown_tenant', 'Known banks: ' + [...TENANTS].join(', '));
      if (!/^[A-Za-z0-9_-]{6,64}$/.test(token)) return bad('invalid_receipt');
      return good({ format: 'ebirr-tenant-link', ref: `${tenant}/${token}`, url: `https://receipt.ebirr.com/${tenant}/${encodeURIComponent(token)}`, ctx: { ref: token, tenant } });
    },
    probe: { input: { receipt: 'nib/chekiprobe000000' }, expect: { status: 200, contentType: 'text/html', bodyIncludes: ['Not Found Page'] } },
  },

  ebirr_local: {
    name: 'eBirr transactioninfo (Ethiopian networks only)', adapter: 'ebirr', kind: 'html', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['transactioninfo.ebirr.com'], roots: ['https://transactioninfo.ebirr.com/'],
    inputs: [{ name: 'receipt', label: 'transactioninfo.ebirr.com receipt link', example: 'https://transactioninfo.ebirr.com/kaafimf-Ebirr/receipt/800000000001' }],
    notes: 'Cheki could never reach this host (not in public DNS). Reaching it from this relay is a real compatibility finding.',
    resolve(i) {
      const u = asLink(str(i.receipt));
      if (!u) return bad('invalid_link', 'Paste the full transactioninfo.ebirr.com link.');
      const m = linkOk(u, 'transactioninfo.ebirr.com') && u.pathname.match(/^\/([A-Za-z0-9]+)-Ebirr\/receipt\/(\d{8,16})\/?$/i);
      if (!m) return bad('invalid_link', 'Expected transactioninfo.ebirr.com/{bank}-Ebirr/receipt/{digits}.');
      const tenant = m[1].toLowerCase();
      if (!TENANTS.has(tenant)) return bad('unknown_tenant', 'Known banks: ' + [...TENANTS].join(', '));
      return good({ format: 'ebirr-transactioninfo-link', ref: `${tenant}/${m[2]}`, url: `https://transactioninfo.ebirr.com/${tenant}-Ebirr/receipt/${m[2]}`, ctx: { ref: m[2], tenant } });
    },
    probe: { input: { receipt: 'https://transactioninfo.ebirr.com/kaafimf-Ebirr/receipt/800000000000' }, expect: {} },
  },

  zamzam: {
    name: 'ZamZam Bank', adapter: 'zamzam', kind: 'json', maturity: 'experimental', access_basis: 'restricted_pending_review', restricted: true,
    hosts: ['receipt-backend.zamzambank.com.et'], roots: ['https://receipt-backend.zamzambank.com.et/'],
    inputs: [{ name: 'receipt', label: 'Receipt link or numeric id', example: '12345678' }],
    notes: 'Restricted: the endpoint wants a credential taken from the bank\'s own web app. Off unless ENABLE_RESTRICTED includes zamzam and ZAMZAM_BASIC_AUTH is set. No credential ships with this relay.',
    resolve(i, env = {}) {
      if (!restrictedEnabled('zamzam', env)) {
        return bad('restricted_adapter_disabled', 'Set ENABLE_RESTRICTED=zamzam and ZAMZAM_BASIC_AUTH (user:password or its base64) to test this one.');
      }
      let id = str(i.receipt);
      const u = asLink(id);
      if (u === null) return bad('invalid_link');
      if (u) {
        const m = linkOk(u, 'receipt.zamzambank.com.et') && u.pathname.match(/^\/receipt\/(\d+)\/?$/);
        if (!m) return bad('invalid_link', 'Use a receipt.zamzambank.com.et/receipt/... link.');
        id = m[1];
      }
      if (!/^\d{1,12}$/.test(id)) return bad('invalid_receipt', 'A ZamZam receipt id is digits only.');
      id = id.replace(/^0+(?=\d)/, '');
      return good({ format: 'zamzam-invoice-json', ref: id, url: `https://receipt-backend.zamzambank.com.et/api/v1/invoice/${id}`, headers: { accept: 'application/json', authorization: `Basic ${basicToken(env.ZAMZAM_BASIC_AUTH)}` }, ctx: { ref: id } });
    },
    probe: { input: { receipt: '999999999999' }, expect: { status: 200, bodyIs: 'null' }, needs_restricted: 'zamzam' },
  },

  wegagen: {
    name: 'Wegagen Bank', adapter: 'wegagen', kind: 'json', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['transinfo.wegagenbanksc.com.et:8011'], roots: ['https://transinfo.wegagenbanksc.com.et:8011/'],
    inputs: [{ name: 'receipt', label: 'Share link or 24-character share id', example: '000SAMP26000000000000001' }],
    notes: 'JSON on port 8011. The printed 16-character Reference No is not a lookup key. Cheki saw it answer intermittently.',
    resolve(i) {
      let id = str(i.receipt);
      const u = asLink(id);
      if (u === null) return bad('invalid_link');
      if (u) {
        if (!linkOk(u, 'transinfo.wegagenbanksc.com.et', '8183')) return bad('invalid_link', 'Use the transinfo.wegagenbanksc.com.et:8183/?id=... link.');
        id = str(u.searchParams.get('id'));
      }
      if (!/^[A-Za-z0-9]{24}$/.test(id)) return bad('invalid_receipt', 'A Wegagen share id is the 24 characters after ?id= in the share link.');
      id = id.toUpperCase();
      return good({ format: 'wegagen-json', ref: id, url: `https://transinfo.wegagenbanksc.com.et:8011/sms_wega/txn/${id}`, headers: { accept: 'application/json' }, ctx: { ref: id } });
    },
    probe: { input: { receipt: 'CHEKIPROBE00000000000000' }, expect: { status: 200, bodyIncludes: ['Transaction not found'] } },
  },

  bunna: {
    name: 'Bunna Bank', adapter: 'bunna', kind: 'json', maturity: 'experimental', access_basis: 'public_receipt_page',
    hosts: ['online.bunnabanksc.com'], roots: ['https://online.bunnabanksc.com/'],
    inputs: [{ name: 'receipt', label: 'Receipt link (online.bunnabanksc.com/receipt/#/...)', example: 'https://online.bunnabanksc.com/receipt/#/XXXXXXXX' }],
    notes: 'JSON. The token lives in the link fragment. The printed transaction number does not work on its own. FAILURE is ambiguous.',
    resolve(i) {
      const token = bunnaToken(str(i.receipt));
      if (!token) return bad('invalid_receipt', 'Paste the whole Bunna receipt link, including the part after #.');
      return good({ format: 'bunna-advice-json', ref: token, url: `https://online.bunnabanksc.com/st_backend/api/v1/advice?data=${encodeURIComponent(token)}`, headers: { accept: 'application/json' }, ctx: { ref: token } });
    },
    probe: { input: { receipt: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' }, expect: { status: 200, contentType: 'json', bodyIncludes: ['"FAILURE"'] } },
  },
};

// ---------- discovery: hosts named by the spec or Cheki, with no confirmed format ----------
// The relay fetches one link on the host and reports exactly what came back, so a parser can be
// written from evidence. These do not extract a canonical receipt.
const DISCOVERY = [
  ['abay', 'Abay Bank', ['abaymobile.com.et'], 'html'],
  ['amhara', 'Amhara Bank', ['receipt.amharabank.com.et', 'transaction.amharabank.com.et'], 'json'],
  ['berhan', 'Berhan Bank', ['transactioninfo.berhanonline.et'], 'pdf'],
  ['oromia', 'Oromia Bank', ['obinfo.oromiabank.com'], 'pdf'],
  ['ahadu', 'Ahadu Bank', ['receipt.ahadubank.com'], 'pdf'],
  ['dashen_superapp', 'Dashen Super App (old)', ['receipt.dashensuperapp.com', 'api.dashensuperapp.com'], 'pdf'],
  ['hulubeje', 'HuluBeje', ['et.hulubeje.com'], 'html'],
];

for (const [id, name, hosts, kind] of DISCOVERY) {
  PROVIDERS[id] = {
    name, adapter: 'capture', kind, maturity: 'discovery', access_basis: 'public_receipt_page', discovery: true,
    hosts, roots: hosts.map((h) => `https://${h}/`),
    inputs: [{ name: 'receipt', label: `Full receipt link on ${hosts.join(' or ')}`, example: `https://${hosts[0]}/...` }],
    notes: 'No confirmed format yet. Paste a real link to capture its shape (status, type, fields). Host comes from a secondary source.',
    resolve(i) {
      const raw = str(i.receipt);
      const u = asLink(raw);
      if (!u) return bad('invalid_link', 'Paste the full https link from the receipt.');
      if (u.protocol !== 'https:' || u.username || u.password || u.port || !hosts.includes(u.hostname)) {
        return bad('host_not_allowed', 'Allowed hosts: ' + hosts.join(', '));
      }
      if ((u.pathname + u.search).length > 600) return bad('invalid_link', 'Link too long.');
      return good({ format: id + '-link', ref: null, url: u.origin + u.pathname + u.search, binary: kind === 'pdf', ctx: {} });
    },
    probe: { input: { receipt: `https://${hosts[0]}/` }, expect: {} },
  };
}

// ---------- restricted adapters ----------
export function restrictedEnabled(id, env = process.env) {
  return String(env.ENABLE_RESTRICTED || '').split(',').map((s) => s.trim().toLowerCase()).includes(id);
}

function basicToken(v) {
  const s = String(v ?? '');
  return s.includes(':') ? Buffer.from(s, 'utf8').toString('base64') : s;
}

// ---------- allowlist ----------
const hostKey = (hostname, port = '') => `${hostname}${port && port !== '443' ? ':' + port : ''}`;
export const ALLOWED_HOSTS = new Set(Object.values(PROVIDERS).flatMap((p) => p.hosts));

// Roots for the "check all hosts" test. Siinqee is left out on purpose.
export function allRoots() {
  const roots = [];
  for (const [id, p] of Object.entries(PROVIDERS)) p.roots.forEach((url, n) => roots.push({ name: n === 0 ? id : `${id}_${n + 1}`, provider: id, url }));
  return roots;
}

export function isAllowedUrl(u) {
  return u.protocol === 'https:' && !u.username && !u.password && ALLOWED_HOSTS.has(hostKey(u.hostname, u.port));
}

// ---------- planning ----------
export function plan(providerId, input, env = process.env) {
  const p = PROVIDERS[providerId];
  if (!p) return bad('unknown_provider', 'See GET /providers.');
  const r = p.resolve(input ?? {}, env);
  if (!r.ok) return r;
  const u = new URL(r.url);
  if (!isAllowedUrl(u)) return bad('host_not_allowed');
  const headers = { ...(r.headers ?? {}) };
  // Some endpoints may answer differently to a script and a browser. Lets a test try both.
  if (input?.browser_ua === true) headers['user-agent'] = BROWSER_UA;
  return {
    ok: true,
    provider: providerId,
    adapter: p.adapter,
    format: r.format,
    ref: r.ref,
    url: r.url,
    headers,
    binary: Boolean(r.binary) || p.kind === 'pdf' || p.kind === 'pdf_json',
    timeout_ms: r.timeout_ms ?? 15_000,
    max_bytes: r.max_bytes ?? (p.kind === 'pdf' ? 3 * 1024 * 1024 : 256 * 1024),
    single_attempt: providerId === 'siinqee',
    ctx: r.ctx ?? {},
  };
}

// ---------- probe expectations ----------
// expect = {} means "not observed before": the probe records what the provider says. Otherwise it
// compares against what Cheki recorded for an unknown reference.
export function matchesExpectation(expect, obs) {
  const keys = Object.keys(expect ?? {});
  if (!keys.length) return null;
  const body = String(obs.body ?? '');
  if (expect.status !== undefined && obs.status !== expect.status) return false;
  if (expect.contentType && !String(obs.content_type ?? '').toLowerCase().includes(expect.contentType)) return false;
  if (expect.bodyIncludes && !expect.bodyIncludes.every((s) => body.includes(s))) return false;
  if (expect.bodyIs !== undefined && body.trim() !== expect.bodyIs) return false;
  return true;
}

// What the page needs to draw its forms. Nothing secret.
export function publicProviders(env = process.env) {
  return Object.entries(PROVIDERS).map(([id, p]) => ({
    id,
    name: p.name,
    kind: p.kind,
    maturity: p.maturity,
    access_basis: p.access_basis,
    restricted: Boolean(p.restricted),
    enabled: p.restricted ? restrictedEnabled(id, env) : true,
    needs_confirm: Boolean(p.needs_confirm),
    inputs: p.inputs,
    notes: p.notes,
    hosts: p.hosts,
    probe: Boolean(p.probe) && !(p.probe.needs_restricted && !restrictedEnabled(p.probe.needs_restricted, env)),
  }));
}
