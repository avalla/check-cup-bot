# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Telegram bot that repeatedly drives the Piedmont CUP website (`cup.isan.csi.it`, "ricetta dematerializzata") with Puppeteer to find and **actually book** an appointment matching date/location filters. Code comments, logs and bot messages are in Italian — keep that convention.

## Commands

Runtime is **Bun** (not Node): Bun auto-loads `.env`, there is no dotenv.

```shell
bun install                     # also downloads Chrome via Puppeteer postinstall
bunx puppeteer browsers install chrome   # if Chrome is missing
bun run start                   # bun main.js
bun test                        # all tests (bun:test)
bun test services/store.test.js # single file
bun test -t "<name pattern>"    # single test by name
bun run lint                    # eslint .
bun run format                  # prettier --write .
```

Deploy: `Dockerfile` (oven/bun + Chromium system libs) or `pm2.config.json` (bun interpreter).

Env vars (see README): `TELEGRAM_TOKEN` (required, module throws at import without it), `CHAT_IDS` (comma-separated whitelist; empty = anyone), `RICETTE_FILE`, `PROXY_SERVER`, `HEADLESS=false`.

## Architecture

Three modules under `services/`, wired by `main.js`:

- **`telegram-bot.js`** — singleton (frozen) that starts polling at import time. Commands are matched with regexes that accept the `@botname` suffix used in groups; `PRENOTA_RE` contains a carefully crafted codice fiscale regex — don't touch it without equivalence tests. Ricetta IDs must match `010A[0-9]{11}`. A fallback `message` handler answers unrecognized commands, so any new command regex must also be added to `COMMAND_REGEXPS`.
  - `_ricette: Map<ricetta, {request, result}>` is the in-memory source of truth for active searches; only `request` is persisted (results contain screenshots).
  - `_runSearch` loops calling `reserve()` with a random 0–3 min delay and no attempt limit; it stops only on `result.confirmed` or `result.error`. `/stop` works by deleting from the map — the loop re-checks `_ricette.has(ricetta)` after every await, so preserve those checks when editing.
  - `_resume()` on startup reloads persisted searches and restarts them staggered (`RESUME_STAGGER_MS`), since each one launches its own Chromium.
- **`reserve.js`** — one full booking attempt per call: launches a fresh stealth Chromium (`puppeteer-extra` + stealth plugin, to keep the site's reCAPTCHA v3 score up), walks pages 1→5 (cf+ricetta → confirm → appointments → riepilogo/"Conferma" → done). Page-3 facts verified on saved pages: in the "Altre disponibilità" list item 0 is the already-proposed slot and has no "Seleziona" button; "Seleziona" returns to page 3 ("Appuntamento aggiornato correttamente") and "Avanti" must be pressed again. On page 4 "Conferma presa visione" appears only for some prestazioni (possibly inside "Note", possibly late): when present it must be clicked before "Conferma", when absent the bot goes straight to "Conferma". `checkAndClickSelector` returns true even when the button is missing — reaching a page must be checked with `waitForSelector`, parses dates with date-fns `it` locale and filters by `maxDays`, `zipFilter` (regex on the 5-digit CAP) and `addressFilter`. If a match is found it **books it**. Returns a result object (`appuntamenti`, `found`, `confirmed`, `error`, `transientRetry`, `images` as `Buffer`s). Error semantics:
  - `error` = permanent → the bot drops the search. Only CUP warnings matching `PERMANENT_ERROR_PATTERNS` (e.g. ricetta "già presente") are permanent.
  - `transientRetry` = anything else → the bot keeps retrying. Warnings not in `TRANSIENT_ERROR_MESSAGES` also set `unknownWarning`, which the bot reports in chat once per distinct text.
  - Browser is always closed in `finally`.
- **`store.js`** — persists active requests to `ricette.json` (gitignored, contains codici fiscali): atomic write (tmp + rename), mode `0600`. On-disk format is `[{ "<ricetta>": { cf, chat_id, giorni_max, filtro_cap, filtro } }]` (see `ricette.json.example`) and is mapped to camelCase request objects in memory. `RICETTE_FILE` is read at import time, so tests re-import the module with a query-string cache buster after setting the env var.

## Gotchas

- `page.screenshot()` returns a `Uint8Array`; it must be wrapped in `Buffer.from()` or `node-telegram-bot-api` treats it as a path/URL.
- date-fns is v2 with deep imports (`date-fns/format/index.js`), required for ESM under Bun.
- Site selectors rely on `span[aria-describedby="…"] button` labels and `.messagifyMsg.alert-danger` warnings; scraping changes should be validated against the live site, there are no tests for `reserve.js`.
