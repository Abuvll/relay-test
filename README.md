# Relay reachability test

A tiny throwaway app. It tells you which provider receipt hosts answer from the network it runs on, and what public IP they see. Use it on AletCloud's free app plan before paying for a server.

## Deploy (AletCloud app hosting)

1. Put `server.js` and `package.json` in a Git repository.
2. Create an app from that repository on the free Solo plan.
3. Set an environment variable `TEST_TOKEN` to a long random value. Without it, every check is disabled.
4. The app listens on the `PORT` environment variable (default 3000) and starts with `npm start`. If AletCloud asks for a port or start command, use those. Check their "Deploy an app" docs for anything different.
5. Open the app's URL, enter the token, and tap **Check all provider hosts**.

To try it locally first: `TEST_TOKEN=abc123 node server.js`, then open http://localhost:3000.

## What the results mean

| Result | Meaning |
| --- | --- |
| `reachable: true`, any status (200, 301, 403, 404) | The host answered over HTTPS from this network. A root page returning 404 is normal. |
| `timeout`, `ECONNRESET`, `ECONNREFUSED`, `EHOSTUNREACH` | Blocked, filtered or down. Repeat at other times of day before concluding it is blocked. |
| `ENOTFOUND` | DNS failed from this network, or the host no longer exists. |
| 403 or 4xx with a `preview` mentioning region or access | Likely an IP or geo block. The preview shows the first 160 characters of the error page, with digits masked. |
| `egress_ip` | The address providers see. Run several times over a few days to see whether it stays the same. If it is `null`, the IP lookup service could not be reached. |

A reachable root page does not prove the receipt endpoints work. Use **Check one URL** with a real receipt link you are entitled to check. It reports status, content type and size only, never the page content.

## Safety limits

- HTTPS only, exact host allowlist, no credentials in URLs, port 443 only.
- Redirects are not followed. The redirect target host is reported.
- At most 30 outbound requests a minute, 10-second timeout, 64 KB read cap.
- Response bodies are never returned. Error-page previews have digits masked.
- Siinqee is excluded on purpose. Its links allow about five views in total, so a probe can use up a customer's link.

## Before you start and when you finish

- Read AletCloud's terms to confirm fetching third-party sites is allowed.
- This is a test tool, not the production relay. Delete the app and rotate the token when you are done.
- A free-app result is a hint, not proof. A server with its own public IP may behave differently.
