# GitHub Verify

The rules this page follows, for any project: `docs/GITHUB-PROVABILITY-STANDARD.md`.

The page answers one question: is this app the one whose source is public? Code: `src/shared/github-verify.ts`
(judgement), `src/main/services/github-verify.ts` (GitHub and installed files), `src/main/services/attestation.ts`
(signatures), `src/renderer/src/screens/GitHubVerify.tsx` (page). Commands: `verify.status`, `verify.run` (`docs/CLI.md`).

## Rules
- Green only for something checked in this run or in the named last check. No proof is grey, an unfinished check is yellow.
- The commit written into the app is its own claim. It turns green only when the installed files are the signed ones.
- An app that checks itself is not independent proof. The page says so and gives commands that do not use the app.
- The page reads GitHub without a token, when it opens or on "Check again".
- Without GitHub every tab keeps its full layout: facts of this computer are filled in, the rest says "Not checked", and a
  warning on top gives the reason (no connection, hourly limit, GitHub error). An older result stays visible with its age.

## Tabs
Overview (result, five links, this installation), Source code (repository, commits, tests), Releases (files, node image),
Licences (what is open, packages), Standards, Check it yourself (commands).

## The five links
| Link | Green when |
|---|---|
| Public source | The repository is public, has our fixed repository id, and its `LICENSE` file is exactly the Sentinel dVPN License (git blob id) |
| Commit | The commit in the app is the one behind the release tag, and the build and computer links hold |
| GitHub build | A Sigstore statement is valid and names our repository id, `release.yml`, the exact tag and a GitHub-hosted machine |
| Release files | Every release file is in that statement with the SHA-256 GitHub reports now |
| This computer | Every installed file equals the signed `FILES-<os>-<arch>.json`, and no unknown program file was added |

What "this computer" compares: every file and shortcut (by its target) in the program folder (macOS: `Contents`).
Extra files count when they can run (programs with or without an extension, scripts). Allowed extras: the Windows
uninstaller and `resources/elevate.exe`, both written by the installer, and on Linux `resources/apparmor-profile`, which
only deb and rpm carry. The list leaves these out. In an AppImage only `resources/` must hold
nothing extra, because AppImage adds start files of its own. Changed and missing files count everywhere.

## Release pipeline (`.github/workflows/release.yml`)
Build on GitHub with read-only rights and list the installed files (`tools/release-files.mjs`). The app folder is listed
twice: before code signing (`UNSIGNED-*.json`) and as people get it (`FILES-*.json`), because a code signature carries its
time and always differs. The `again` job builds the commit on another machine; only when every unsigned file is equal does
`tools/compare-builds.mjs` write `REPRODUCED-*.json`, else the release stops. One separate job then adds
an SPDX list and `SHA256SUMS`, signs everything with `actions/attest` and makes a draft. A person publishes the draft.
Switch on immutable releases first: they lock files and tag at that moment. All steps: `docs/RELEASE-100-PERCENT.md`.

## Two standards rows that need more than the five links
- **Reproducible Builds:** `REPRODUCED-*.json` and `UNSIGNED-*.json` are both in the signed statement and name this release,
  every file was equal, and the released files differ from the unsigned ones only where code signing writes.
- **Code signing:** Windows says `Valid` for the running program; macOS has a Developer ID that passes `codesign` and
  `spctl` (ad-hoc never counts). Linux checks no certificate, so there the signature of the release workflow is the answer.

## Adopted
| Standard | Use |
|---|---|
| [SLSA Build](https://slsa.dev/spec/v1.2/build-track-basics), [in-toto](https://in-toto.io/) | Form of the build statement. GitHub's statements are Level 2; Level 3 needs a reusable workflow |
| [Sigstore](https://docs.sigstore.dev/) | Signature and public log, checked with `@sigstore/verify` |
| [GitHub artifact attestations](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations) | Where the statement is made and stored |
| [Immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases) | Draft, attach all files, publish |
| [SPDX](https://spdx.dev/) | `npm sbom` output in the release |
| [Electron fuses](https://www.electronjs.org/docs/latest/tutorial/fuses) | Already on in `electron-builder.yml` |

Ideas taken from other apps, no code: exact tag in the signer check (Vayu), GitHub-hosted machines only (Tinfoil), a separate
reason for each failure and `original-fs` for `app.asar` (tuff), sign then draft then publish (Zulip, teams-for-linux, rotki).

## Not adopted
- **Score badges (OpenSSF Scorecard, Best Practices):** a badge gets read instead of the proof. F-Droid warns of the same.
- **"Reproducible" as a claim of our own:** the row reads only the signed result of the second machine. `tools/verify-build.mjs`
  is for people who build it themselves. Tested (2026-12-15, Windows): two builds of the same tree are byte-identical; against a packaged app.asar all 12,072 package files
  match (packages are compared by their path inside the package, because electron-builder moves nested copies up), and one
  changed or extra program file fails the run.
- **REUSE headers, CycloneDX:** the licence file and SPDX already cover this here.
- **ETag requests:** GitHub counts them in full without a login. One check uses about 10 of 60 hourly requests, so a result
  is kept for 10 minutes.

## Upkeep
- `src/main/services/sigstore-root.json` is Sigstore's public root (first line of `gh attestation trusted-root`). Refresh it
  before each release.
- If the repository, workflow file name or licence changes, change `src/shared/github-verify.ts` in the same release.

## Open
- v0.3.3 and older have no statement: their Windows and Linux files were not built by the workflow. It cannot be added later.
- The workflow ran in a test repository (2026-12-23): all five links held in installed apps. The product's own first release made
  by it is still to come.
- The source commit of node image 0.3.11 is not public. Installers carry no real
  certificate yet. Commits in the public repository are not signed yet: upload with `tools/publish-public.mjs`.
