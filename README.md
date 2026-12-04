# Relay test (v0.5)

A throwaway app that answers one question: **which providers can we reach from an Ethiopian IP, and does each one's answer match what we expect?** It covers 22 providers. Use it on AletCloud's free app plan before paying for a server. It is a test tool, not the production relay.

## Update an existing deployment (Termux)

Download the files, then:

```
cd ~/relay-test
cp -f ~/storage/downloads/{server.js,receipt.js,common.js,extract.js,providers.js,pdf.js,package.json,README.md,*.test.js} .
git add . && git commit -m "All providers" && git push
```

Redeploy in AletCloud. `TEST_TOKEN` stays as it is. Optional variables are listed at the end.

## The three-step compatibility test

Enter the token on the page (it is not remembered).

1. **Check all provider hosts.** Which hosts answer at all, and what IP they see.
2. **Probe all providers.** Sends one made-up reference to each provider and compares the answer with what Cheki's research recorded for an unknown reference (status, content type, text). No receipt needed. Each row says:
   - `matches Cheki`: the endpoint, headers and not-found shape all behave as expected.
   - `DIFFERENT`: reachable, but it answers differently. That is the most useful result.
   - `recorded`: nobody had seen this answer before (Telebirr, M-Pesa, eBirr transactioninfo). The run records it.
   - not reachable: with the reason (`timeout`, `ENOTFOUND`, `ECONNREFUSED`).
3. **One receipt.** Pick a provider, paste a real receipt link or number, tap **Get receipt details**. Do this once per provider, and ideally once per transaction type.

Then tap **Build compatibility report**. It makes a table from this session with outcomes and field names only (no names or numbers), safe to copy and send.

## Providers

| Provider | You give it | Format | Notes |
| --- | --- | --- | --- |
| Telebirr | receipt number or link | HTML | Seen on one real receipt type. |
| CBE (receipt ID) | `mbreciept.cbe.com.et` link or ID | JSON | Needs the web app's headers (built in). Richer than the PDF, field names unconfirmed. |
| CBE (FT reference, older) | FT reference + receiving account | PDF | Often down. |
| Bank of Abyssinia | reference + 5 account digits, or slip link | JSON | |
| Dashen | FT Ref (16 characters) | HTML | |
| Awash | SMS share link (port 8225) | HTML | Several layouts. |
| M-Pesa | transaction number | JSON holding a PDF | Geo-restricted outside Ethiopia. |
| Zemen | share link | PDF | |
| CBE Birr | receipt number + payer phone, or full link | PDF | A wrong pair returns an empty page, never an error. |
| Siinqee | link + tick the confirm box | HTML | A link opens about 5 times in total. One request, never retried, never probed. |
| eBirr (Nib, Wegagen, Ahadu, KAAFI, Coop) | `receipt.ebirr.com/{bank}/{token}` | HTML | |
| eBirr transactioninfo | `transactioninfo.ebirr.com/...` link | HTML | Cheki could never reach it. Reaching it from here is a real finding. |
| Wegagen | share link or 24-character id | JSON | |
| Bunna | full link (token is after the `#`) | JSON | |
| ZamZam | link or id | JSON | **Restricted, off by default.** See below. |
| Abay, Amhara, Berhan, Oromia, Ahadu, Dashen Super App, HuluBeje | full receipt link | any | **Capture only.** No confirmed format, so it reports what came back (status, type, fields, text) rather than a receipt. |

## What comes back from a check

- `outcome`: `receipt_found`, `not_found`, `unreadable` (a page came back but fields are missing), `rejected` (headers or credential refused), `blocked`, `unavailable`, `pdf_received`, `captured`, or `provider_unreachable`.
- `receipt`: one shape for every provider: reference, status, type, money in santim, payer, receiver, reason, channel, date (`occurred_at_raw` as printed, `occurred_at` as a timestamp, `occurred_at_precision`).
- `parse`: found and missing core fields, `totals_consistent`, and `notes` for every assumption made (for example `date_assumed_eat`, `date_order_assumed_dmy`).
- `fields_raw`, `raw_text` or `body_preview`: what the provider actually sent, so a parser can be fixed from evidence.
- `source`: host, HTTP status, content type, size, time, and a layout fingerprint.

`totals_formula_confirmed` is `true` only for Telebirr. For the others, a `false` in `totals_consistent` may mean our fee formula is wrong, not that the receipt is.

## Things to know before trusting a result

- **Only Telebirr was ever checked against a real receipt.** Every other adapter was ported from Cheki's code and tests. Its tests here use invented data shaped like what Cheki recorded. A pass means the port matches that shape, not that the provider still answers that way. That is what steps 2 and 3 are for.
- **PDF providers need a PDF reader.** The package lists `unpdf` as optional. If a PDF provider returns `pdf.text_unavailable:unpdf_not_installed`, the platform did not install it. Tick **Include the PDF in the output** and send me the PDF instead. The PDF reader path itself has not been run against a real PDF.
- **Dates with no offset are taken as East Africa Time and flagged.** Day/month order is declared per provider where known (CBE older: month first; Siinqee: day first). M-Pesa's is assumed day-first and flagged.
- **Account numbers:** Wegagen's and ZamZam's records carry full account numbers that their receipt pages do not show, so those are masked in the response (Wegagen by its own display rule, ZamZam by keeping the first digit and last 4). Bunna's are masked the same way as ZamZam's when the record is not already masked, which is a precaution, not something checked against Bunna's page. Each of these adds `account_masked_by_relay` to `parse.notes`. Other providers' values are returned as printed, including phone numbers.
- **Bunna's `FAILURE`** is the same for an unknown token, a malformed one and probably its own errors, so it is reported as `not_found` with a note, not as proof of a fake.
- The probe's unknown references are made up and harmless. Siinqee is never probed.

## Restricted adapter: ZamZam

ZamZam's endpoint wants a credential taken from the bank's own web app. No credential ships with this relay, and the adapter is off. To test it, set `ENABLE_RESTRICTED=zamzam` and `ZAMZAM_BASIC_AUTH` (`user:password`, or its base64). Decide whether you are comfortable relying on that before you do.

## Optional environment variables

- `TEST_TOKEN` (required): without it every check is disabled.
- `ENABLE_RESTRICTED`, `ZAMZAM_BASIC_AUTH`: see above.
- `CBE_APP_ID`, `CBE_APP_VERSION`: override the CBE web app headers if CBE rotates them. A `400 Missing Headers` from CBE shows as `rejected`.

## Other endpoints (API only)

`GET /providers`, `GET /probe-all`, `POST /check` (`{provider, receipt, account?, phone?, include_pdf?, browser_ua?, confirm_limited_views?}`), `POST /receipt` (Telebirr, as in v0.4), and `POST /verify`, which now takes a `provider`: it extracts, compares with an expected amount and receiver (`expected_account` for non-Telebirr), and can block a receipt being used twice. A provider that prints no status gets `status_completed: review` rather than a pass. Claims live in memory and reset on restart. `browser_ua: true` sends a browser User-Agent, to test whether a provider treats scripts differently.

## Safety limits

- HTTPS only, GET only, no credentials in URLs, redirects not followed.
- Exact host and port allowlist per provider. A link on any other host or port is refused, including near-miss hostnames.
- At most 60 outbound requests a minute, with timeouts and read caps.
- A token is required for everything except the page itself.
- `/check` returns full receipt details to whoever holds the token. Keep it private, and delete the app when you finish.

## Tests

`npm test` runs the whole suite offline: the adapters against invented responses, the registry and allowlist, and the real server with the provider hosts stubbed.
