# Languages

The app ships in English, Spanish, Portuguese (Brazil), French, German, Russian, Simplified Chinese,
Japanese, Korean, Persian and Arabic.
People pick one in the top bar or in Settings → App preferences. Until they do, the app follows the
system language, then falls back to English.

## Add or change text

- The English sentence is the key: `t('Node {name} started', { name })`.
- Text in a constant: `msg('Overview')` there, `t(...)` where it is shown. Skipping `t()` does not compile.
- Links or elements inside a sentence: `rich('Open <0>My Nodes</0> to see it.', undefined, [<a … />])`.
- Numbers for display: `fixed(value, digits)`, `timeUnit(value, 'hour')`, or `toLocaleString(intlLocale())`.
  Inputs and commands always use a dot.
- The background process sends finished English sentences. The window matches them to the same entries.
- Run `node tools/i18n-extract.mjs`, then add the new text to every file in `src/renderer/src/i18n/locales/`.

`tests/unit/i18n.test.ts` fails when any language lacks a text, changes a `{placeholder}`, or is out of date.

## Add a language

1. Copy `locales/en.json` to `locales/<code>.json` and translate every value.
2. Add it to `LOCALES` in `src/renderer/src/i18n/config.ts`.
3. Add its tray and save-dialog text to `src/main/services/main-text.ts`.
4. Look at every page and dialog at 1024×640.

Command output, logs and raw tool errors stay in English so bug reports can be read by anyone.

## Right to left

Arabic and Persian mirror the whole window (`RTL_LOCALES` in `config.ts` sets `dir="rtl"`).

- Style with start and end, never left and right: `margin-inline-start`, `inset-inline-end`, `text-align: start`,
  `textAlign: 'end'`, `ms-2`, `pe-4`. The few rules CSS cannot mirror are in `styles/rtl.css`.
- An icon that points along the text goes in `DIRECTIONAL` in `components/MIcon.tsx`.
- Addresses, commands, paths and logs stay left to right: use the `mono` classes. Put a signed amount in `<bdi dir="ltr">`.
- Both languages use the digits 0–9, like the commands and the block explorer.
- In texts, write "in the list", not "on the left".
