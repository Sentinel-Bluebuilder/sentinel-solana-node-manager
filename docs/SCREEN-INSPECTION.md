# Screen inspection

Opens every screen of the real app with no window on screen, at set sizes, themes, languages and data, measures
tables and layout, and saves screenshots. Brief: `Desktop/sentinel-design-standard/docs/NODE-MANAGER-SCREEN-INSPECTION.md`.

## Turning it on
- **One run, no window:** `npm run build`, then `npm run inspect` (options below). Or start the app with
  `--inspect-headless` (or env `SNM_HEADLESS=1`). That run uses its own data folder (`--user-data-dir=<path>`,
  default `%APPDATA%/sentinel-node-manager-inspect`), so it runs beside the owner's open app and never touches the
  live wallet, ledgers or settings. No tray, updater, chain work or sounds; the window is made and never shown.
- **In the normal app:** Settings → App → Developer → **Screen inspection** (off by default, saved with the
  settings). While on, a line under it gives the port. Turning it off closes the port at once and puts the window
  size, theme and language back as they were.

## The port
- `127.0.0.1` only, random free port, written with a one-run token to `<userData>/inspect/port.json`.
- `POST /` with `Authorization: Bearer <token>` and JSON `{"cmd": "...", "args": {...}}`. Requests with an
  `Origin` header (any web page) or a foreign `Host` are refused. One command at a time.
- Read-only: no command sends a transaction, signs, reads keys, exports a wallet or changes stored settings.

| cmd | args | does |
|---|---|---|
| `ui.pages` | | every page, its tabs, named node states, data sets (`src/shared/inspect.ts`) |
| `ui.open` | `page`, `tab?`, `params?` | goes there through the app's router; returns when settled (`settled`, `quiet`, `ms`) |
| `ui.size` | `width`, `height` | window content size (the live window's fixed size is lifted for the run) |
| `ui.theme` | `theme` dark/light | |
| `ui.language` | `code` (en, fa, ar, …) | |
| `ui.data` | `set` | `live` = the app's own data; `normal`, `large`, `tiny`, `empty`, `errors`, `long` = simulation inside the app |
| `ui.inspect` | `where?`, `align?` | measurement report + design notes |
| `ui.screenshot` | `file?`, `inline?`, `maskAddresses?` | PNG via `capturePage`, into the run folder |
| `ui.hover` / `ui.focus` | `selector` | real pointer / keyboard input (simulation or headless run only, like `ui.switch`) |
| `ui.switch` | `selector` | clicks once; boxes of cards, bars, tables before and after + `SHIFT` notes |
| `ui.state` | | route, theme, language, data set, window size, run folder |

## The run (`npm run inspect`)
Options: `--pages a,b` `--sizes 1024x640,1280x720` `--themes dark,light` `--data normal,live,large…`
`--user-data-dir <path>` `--mask` `--keep`. Writes `<userData>/inspect/<date-time>/`: `report.json`,
`problems.txt`, `failures.txt`, `<page>-<tab>-<size>-<theme>.png`.

**Exit code = runner health only:** non-zero when a screen fails to open, settle, resize or capture.
**Design notes never fail a run** (owner, 2026-12-16): `problems.txt` is a report for the Design Standard session,
which owns every design change. Rule ids, line format and thresholds are theirs (`src/main/services/inspect/rules.ts`).

## Code
`src/main/services/inspect/{server,commands,measure,rules}.ts`, `src/shared/inspect.ts`,
`src/renderer/src/lib/inspect-hook.ts` (page side, reached only by main's `executeJavaScript`),
preload `api.inspect.pending()` (reads in flight), data sets in `tools/report-simulation/seed.ts`,
runner `tools/inspect/run.mjs`, tests `tests/unit/inspect.test.ts`.

## Pictures that match the screen (all three systems)
- A window that is never shown stops making frames, so captures came back one or more pages behind. The headless
  window is therefore shown but fully transparent, click-through, out of the taskbar and never focused, with
  Chromium's occlusion and background throttling off (`entry.ts`, `index.ts`).
- Page fades are finished before measuring (`finishAnimations` in `inspect-hook.ts`).
- `ui.screenshot` waits for two real frames (up to 2 s), then captures until two pictures in a row are identical
  (at most six tries; `stable` says whether it got there).
- The runner fails a screen whose picture is byte-identical to the previous, different screen.
- Linux runs need a display: `xvfb-run`. On Ubuntu 24.04 Chromium's sandbox must be allowed (see the GitHub
  workflow `inspect.yml` in the mac-test repo).

## Limits
- Settled = no read pending, fonts ready, no structural DOM change for two frames; ticking text counts only in the
  first 1.5 s (`quiet: false` says something still ticks).
- The `progress` page needs a real deploy and is listed but not opened.
- `ui.switch` matches boxes by order; a control that adds a card above others reports them as moved.
