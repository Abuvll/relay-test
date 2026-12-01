# Relay test (v0.4)

A throwaway app with two jobs:

1. **Reachability:** which provider receipt hosts answer from this network, and what public IP they see.
2. **Telebirr extraction:** give it a receipt number, get back every detail on the receipt as JSON.

Use it on AletCloud's free app plan before paying for a server. It is a test tool, not the production relay.

## Update an existing deployment (Termux)

Download the five files, then:

```
cd ~/relay-test
cp -f ~/storage/downloads/{server.js,receipt.js,receipt.test.js,package.json,README.md} .
git add . && git commit -m "Fix receiver name, add timestamp" && git push
```

Then redeploy the app in AletCloud. `TEST_TOKEN` stays as it is.

## Using the page

Enter the token every time you reload. The page does not remember it.

Type a receipt number (or the full receipt link) and tap **Get receipt details**. Use **Copy output** to copy the result.

## What comes back

One JSON object per receipt:

- `receipt`: reference, status, transaction type, money (settled amount, discount, service fee, VAT, stamp duty, total paid, in santim), payer (name, telebirr number, account type, tax lines), issuer (Ethio telecom's TIN and VAT lines), receiver (name, account number), payment mode, reason, channel, and the date both as the page shows it (`occurred_at_raw`) and as a timestamp (`occurred_at`).
- `receipt_found`: `false` with a reason code if the page does not show the receipt number you asked for. A 200 page is not enough on its own.
- `parse`: which key fields were found and which are missing, and `totals_consistent`, which checks that settled amount + fees + VAT + stamp duty - discount equals the total paid. A `false` means a field was misread or the page changed.
- `fields_raw`: every label the parser recognised, with the raw value.
- `raw_text`: everything on the page, in order. If any field is `null`, this shows what the page actually says, so the parser can be fixed.
- `source`: HTTP status, size, time, and a layout fingerprint that changes if Telebirr changes the page.

## Limits to know

- **The parser has now been checked against the real page's structure** (labels and order) from a real run. It has seen one receipt type: "Send Money to Registered Customer". Other types (to a bank, to a merchant, airtime) may use different labels, so check `parse.fields_missing` and `raw_text` on each new type.
- **Dates are day-month-year, 24-hour.** This was confirmed from a receipt dated 27-01-2026. `occurred_at` assumes East Africa Time (UTC+3), which has no daylight saving.
- **Phone numbers come masked from Telebirr itself** (for example 2519****0446). The app returns them as the page shows them.
- **Only Telebirr extraction exists.** The other hosts are reachability checks only.
- **Optional `/verify` endpoint** (API only, not on the page): extracts, then compares with an expected amount and receiver, optionally checks age with `max_age_minutes`, and can block a receipt from being used twice. Claims live in memory and reset on restart.

## Safety limits

- HTTPS only, exact host allowlist, no credentials in URLs, port 443 only. Receipt numbers must be 6 to 20 letters or digits.
- Redirects are not followed.
- At most 30 outbound requests a minute, with timeouts and read caps.
- Siinqee is excluded on purpose. Its links allow about five views in total.
- A token is required for everything except the page itself. With no `TEST_TOKEN` set, every check is disabled.
- The `/receipt` response contains full personal details. Keep the token private, and delete the app when you finish.

## Tests

`npm test` runs 20 tests. The main fixture reproduces the real page's label text and order with invented names and numbers. Two other layouts are guesses kept as extra coverage.
