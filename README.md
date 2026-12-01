# Relay test (v0.2)

A throwaway app with two jobs:

1. **Reachability:** which provider receipt hosts answer from this network, and what public IP they see.
2. **Verification prototype:** fetch a Telebirr receipt, read it, compare it with what you expected, and stop the same receipt being used twice.

Use it on AletCloud's free app plan before paying for a server. It is a test tool, not the production relay.

## Update an existing deployment (Termux)

Download the five files, then:

```
cd ~/relay-test
cp -f ~/storage/downloads/server.js ~/storage/downloads/receipt.js ~/storage/downloads/receipt.test.js ~/storage/downloads/package.json ~/storage/downloads/README.md .
git add .
git commit -m "Add receipt verification prototype"
git push
```

Then redeploy the app in AletCloud. `TEST_TOKEN` stays as it is.

## Using the page

Enter the token every time you reload. The page does not remember it.

**Verify a Telebirr receipt**
- Receipt number (or the full receipt link), expected amount in birr, and the expected receiver name. A phone or account is optional but helps.
- Leave "Claim" unticked for a dry run. Tick it to mark the receipt as used when it is confirmed.
- Use only receipts you are entitled to check, such as your own payments.

**Inspect layout (values masked)**
Fetches the receipt and shows the page's structure: labels as they are, every other value replaced (letters become `x` or `X`, digits become `#`). Send this output back to tune the parser. It contains no names, numbers or amounts.

**Reset claims** clears the used-receipt list so you can retest the same receipt.

## What a verification checks

| Check | Passes when |
| --- | --- |
| receipt_exists | The page shows the receipt number you asked for |
| status_completed | The transaction status reads completed or success |
| amount_match | The settled amount equals your amount (optional tolerance) |
| receiver_match | The receiver name (and phone or account) match. A partial match gives `requires_review` |
| unique_claim | This receipt has not already been claimed |
| fresh, not_reversed | Not evaluated yet. The date format is unconfirmed |

The verdict is `confirmed` only if every evaluated check passed. A page with no readable receipt fields is `not_confirmed` with `receipt.unreadable`, even if the provider answered 200. A provider error or timeout gives `status: failed` and no verdict.

## Limits to know

- **The parser was written without seeing the real page.** Labels come from open-source parsers. If `parse.fields_missing` is not empty, run Inspect layout and send the output.
- **Claims are in memory.** They are lost when the app restarts or redeploys, and only a hash of the receipt number is kept. A real system needs a database with a unique constraint.
- **Freshness is not checked yet.** Telebirr's date format (day-month or month-day) needs confirming first.
- **Personal data:** responses never include payer details. Receiver names, receipt numbers and accounts are masked. The payment date is shown.
- **Single provider:** only Telebirr verification exists. The other hosts are reachability checks only.

## Safety limits

- HTTPS only, exact host allowlist, no credentials in URLs, port 443 only. Receipt numbers must be 6 to 20 letters or digits.
- Redirects are not followed.
- At most 30 outbound requests a minute, with timeouts and read caps.
- Siinqee is excluded on purpose. Its links allow about five views in total.
- A token is required for everything except the page itself. With no `TEST_TOKEN` set, every check is disabled.

## Tests

`npm test` runs 15 tests on **synthetic** receipts (invented names, guessed layouts). They prove the logic works, not that it matches Telebirr's real page.

## When you finish

Delete the AletCloud app, rotate or remove `TEST_TOKEN`, and run `gh auth logout` in Termux.
