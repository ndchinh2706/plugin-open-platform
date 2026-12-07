# pcheat Reader (Web plugin)

A phone-side H5 plugin that turns an existing [pcheat](https://github.com/ndchinh2706/pcheat)
server into a split HUD reader on MemoMind glasses: **INBOX (Telegram relay) on
top, deck + `#MCQ` answer key below**, LaTeX rendered on the phone. No server
change is required.

```
pcheat server ──WS /ws?user=u&topics=deck,messages──► plugin (App WebView)
        └──REST /api/deck/:u · /api/messages/:u──► fallback poll
                                    │
                        text objects  or  GRAY_4 bitmap (MathJax)
                                    ▼
                              glasses HUD
```

## HUD layout

```
┌──────────────────────────────────────────────┐
│ INBOX                                        │  chat pane (messages feed)
│ QA: 1A 2B 3D 4C 5B 6BD 7A 8C 9C 10D 11A       │
│ QA: câu 1-11 xong, chờ phần tiếp             │
├──────────────────────────────────────────────┤
│ #MCQ                                         │  deck pane (compiled deck)
│ 1B 2B 3D 6BD 9C 12A 25C 29B 37B              │
│                                              │
└──────────────────────────────────────────────┘
pcheat · 11/11 · p2/2 · LIVE                     status strip
```

The split can be turned off in the phone UI (`Chia màn hình`) for a full-screen
deck. `INFO`-style content is plain text, so the answer grid keeps its columns.
The HUD is frameless: no pane borders are drawn in either render mode, in both
the bitmap path and the firmware text objects.

## Deck + message feeds

- Deck: `GET /api/deck/:u` and WS `{type:'deck'}` frames (`deck.compiled`), the
  same contract the Rokid build uses — essay pages, or the `#MCQ` page compiled
  from the collaborative A/B/C/D map, depending on the admin mode lock.
- Inbox: `GET /api/messages/:u?limit=8` and WS `{type:'message'}` frames
  (`topics=deck,messages`). This is the pane where relayed chat/answers appear.
- Reconnect: WS with 250 ms → 10 s backoff, REST poll every 15 s while the
  socket is down. The last good deck stays on screen.

### Telegram INBOX

The plugin can also long-poll the **Telegram Bot API directly** (the same
approach as the Rokid `TelegramClientRokid` / TelegramGlasses app): enter a bot
token and optionally a chat ID in the phone UI, tick `Bật INBOX Telegram`, and
human messages from that chat land in the INBOX pane. No server relay needed.

- URL: `GET https://api.telegram.org/bot<token>/getUpdates?offset=…` — a simple
  request, so there is no CORS preflight; the Bot API answers `Access-Control-
  Allow-Origin: *`.
- Bots are filtered out, empty text is ignored, and a chat ID narrows delivery.
- One consumer per bot: if another client (e.g. the Rokid app) polls the same
  token, Telegram returns 409 and the chip shows `TG bot bận` — use a second bot
  or stop the other client.
- The token is stored in the plugin's storage on the phone (personal use). If
  the token must stay server-side, use `POST /api/message` from a relay instead
  and leave Telegram disabled here.

Messages from both sources are merged, sorted by timestamp, and fed to the
INBOX ticker:

- A new message starts the window at the **first line of that message**, so a
  long message is read from the top.
- While lines remain below the window, it scrolls down **one line every 2 s**.
- After the window reaches the newest line, `INBOX tự xoá sau` seconds of
  inactivity clear the pane (default 20 s, `0` disables). The pcheat REST poll
  cannot bring cleared messages back: a cutoff timestamp filters them.

## LaTeX (bitmap mode)

The firmware has no math renderer, so `LaTeX` mode rasterizes the frame **on the
phone**:

- text drawn with the WebView system font (Vietnamese diacritics included),
- `$…$` / `$$…$$` / `\(…\)` / `\[…\]` rendered by **MathJax 3** (SVG output →
  `Image` → canvas; vector paths, no font files inside the image),
- the 600×350 canvas converted to GRAY_4 and pushed as four horizontal tiles
  through `display.updateImage` (each tile ≈ 26 KB, well under the 81,901-byte
  channel limit).

Render-mode picker: `Auto` (bitmap only when the current screen contains math),
`LaTeX` (always bitmap), `Chữ` (three firmware text objects, lowest latency).
Pagination is LaTeX-aware: a `$…$` span is never split across lines, so a
`\frac` cannot be cut into `\fr` + `ac`.

MathJax is vendored under `vendor/mathjax/` (Apache-2.0, `tex-svg.js` ≈ 2.1 MB).
It runs under the strict CSP below without `unsafe-eval`; loading it is what
makes the package ~2.2 MB instead of 23 KB.

## Glasses controls

| Input | Action |
| --- | --- |
| Primary single click | next screen |
| Primary double click | previous screen |
| Primary long press | refresh deck + inbox now |
| Head gesture left / right | previous / next screen |
| Head nod | refresh now |

Phone UI: same navigation, arrow keys, INBOX preview, server/user fields,
split and render-mode toggles.

## Run and test

```sh
# unit tests (no browser needed)
node --test tools/test/pcheat-reader.test.mjs

# Browser Studio (no .gmp required)
node tools/run-browser-studio.mjs --plugin examples/pcheat-reader

# Desktop Studio (recommended): import the workspace root, select this Web
# plugin with the stock Web Bridge glasses plugin.
```

Approve `display`, `device.events` (button, imuGesture, connection) and
`network` in the Studio authorization panel. `storage` is optional and only
remembers server/user/layout/Telegram settings.

### Preview the HUD without glasses

`preview.html` renders the exact bitmap path on a 600×350 canvas:

```text
/plugin/preview.html?split=1&s=0
/plugin/preview.html?split=1&find=%23MCQ&chat=QA%3A%201A%202B%203D
/plugin/preview.html?split=0&page=$$SDR=\frac{a}{b}$$
```

Parameters: `server`, `user`, `s` (screen), `find` (substring), `split=0|1`,
`chat` (`|`-separated lines), `page` (raw page text). It makes no Bridge calls.

## Package

```sh
node tools/build-mmpkg.mjs examples/pcheat-reader dist/pcheat-reader-0.1.0.mmpkg
```

Install through the official App's Developer Workbench QR from Studio.

## Server configuration

Default `https://pt.nguyenchinh.dev`, user `ndc` (editable, persisted). The CSP
in `index.html` allows network access **only** to those origins:

```text
connect-src 'self' https://pt.nguyenchinh.dev wss://pt.nguyenchinh.dev https://api.telegram.org
```

Add another host's `https://` and `wss://` origins if you point the plugin
elsewhere; do not widen it to `https:`.

## Verified

- `node --test tools/test/pcheat-reader.test.mjs` — 18 tests: pagination,
  LaTeX-aware wrapping, frame/body parsing, chat formatting, GRAY_4 packing,
  tiling, status formatting.
- `node tools/build-mmpkg.mjs …` — manifest policy and package build.
- Headless Chrome render against the live deck (`pt.nguyenchinh.dev`), strict
  CSP: split layout, chat lines, `#MCQ` grid, and display/inline math all
  rasterize correctly.

Pending (hardware): install on glasses; confirm button/gesture mapping and
reconnect; check that four bitmap tiles per screen change feel acceptable over
Bluetooth (use `Chữ` mode if not).
