# LeetCode Daily Sync (browser extension)

Does two jobs: keeps the server's copy of your LeetCode session fresh, and
submits the daily problem from this browser.

## Daily submission

LeetCode puts a Cloudflare challenge on `/problems/<slug>/submit/` and
`/submissions/detail/<id>/check/`, which a server can't pass. GraphQL is still
open, so the work is split:

- `GET /api/extension/job`: the server finds today's problem, ranks the
  community solutions and extracts their code (or answers `done` if already
  accepted today)
- the extension opens the problem page in a **background tab** (a real browser
  clears Cloudflare's check by itself), runs submit + poll inside that page,
  then closes the tab
- `POST /api/extension/report`: the server logs the `Submission` row and sends
  the usual Telegram message, marked "Via: browser extension"

It checks every 30 minutes and on browser startup, and runs once per UTC day
(the daily rolls over at 00:00 UTC, the server cron fires at 01:00 UTC and skips
anyone already accepted). A run that never reached LeetCode (tab stuck on the
challenge, app unreachable) is retried on later checks, up to 3 times a day.
The popup's **Submit today's problem now** runs it immediately.

## Session sync

Reads the live `LEETCODE_SESSION` / `csrftoken` cookies out of this browser and
pushes them to the app, twice a day. As long as you stay logged in to
leetcode.com in this browser, the server's copy never goes stale — so the 01:00
UTC cron stops failing on an expired token.

`LEETCODE_SESSION` is `httpOnly`, so page JS (and therefore a bookmarklet)
cannot read it. Only an extension holding the `cookies` permission can, which
is why this exists as an extension rather than a snippet.

## Setup

1. Put a secret in your env (both locally and in Vercel):

   ```
   EXTENSION_SECRET="$(openssl rand -base64 32)"
   ```

   If your database holds more than one user, also set `EXTENSION_USER_EMAIL`
   to the account the cookies belong to.

2. Load the extension: `chrome://extensions` → enable **Developer mode** →
   **Load unpacked** → select this `extension/` folder.

3. Open the extension popup, enter your app URL and the same secret, hit
   **Save**, then **Sync now**. Chrome will ask for permission to talk to your
   app's origin.

A red `!` badge on the extension icon means the last sync or the last daily
submission failed; open the popup for the reason.

## Limits

- Only submits while this browser is running and logged in to leetcode.com.
  If it's closed all day, the 01:00 UTC cron still tries, and will likely be
  blocked by Cloudflare.
- Only syncs while this browser is running. If the machine is off for longer
  than the session lifetime, the token still ages out.
- Chrome / Edge as written. Firefox needs `background.scripts` instead of
  `service_worker` in the manifest.
