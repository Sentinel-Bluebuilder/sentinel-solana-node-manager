# Release with everything green on GitHub Verify

Goal: 5 of 5 links and 10 of 10 standards in an app installed from the published release.
Rehearsed on real GitHub on 2026-12-23 with test release v0.4.2: 10 of 10 in all Windows (test certificate) and Linux
packages, 9 of 10 on macOS (no certificate), updates from v0.3.3 included. Record:
`safelife4200-ship-it/sentinel-node-manager-release-test`, runs 51318332155, 51318836771 and 51375121105. What each row of the page means:
`docs/GITHUB-VERIFY.md`.

## Once
| Do | Why |
|---|---|
| GitHub must allow Actions on the account that owns the repository | No Actions, no build and no signature: links 2 to 5 stay open |
| `gh api -X PUT repos/<owner>/<repo>/immutable-releases` **before** the first release | "GitHub immutable releases". It cannot be added to a published release |
| Add the certificates below | "Code signing" on Windows and macOS. Without them the app is honest: 9 of 10 there, 10 of 10 on Linux |

### Certificates (the owner adds these in the repository settings; nobody else sees them)
Nothing in the code changes: signing switches on when the secrets exist.

| System | Secrets | Variables |
|---|---|---|
| Windows (Azure Artifact Signing) | `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | `WIN_PUBLISHER`, `WIN_SIGN_ENDPOINT`, `WIN_SIGN_ACCOUNT`, `WIN_SIGN_PROFILE` |
| macOS (Developer ID and notarization) | `MAC_CERTIFICATE` (.p12 as base64), `MAC_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` | `MAC_IDENTITY` (name without "Developer ID Application:"), `APPLE_TEAM_ID` |

Not tested yet, because there is no real certificate: the Azure and Apple steps themselves. The order around them (compare
unsigned, sign, list) was tested on Windows with a throwaway certificate. Make a test release first when they arrive.

## Every release
1. All work is on `main` and CI is green on Windows, macOS and Linux.
2. `version` in `package.json` and `package-lock.json` is the new one. The tag is `v` + that version.
3. Refresh `src/main/services/sigstore-root.json`: first line of `gh attestation trusted-root`.
4. `LICENSE` is unchanged. The page compares it exactly.
5. Export the public code into an empty folder and scan it for secrets.
6. Upload with `node tools/publish-public.mjs <folder> <owner/repo> "<message>" 20`. **Never `git push` to the public repo:**
   those commits are unsigned, and one of them among the last 20 before the tag turns "Signed commits" off. First time: 20
   commits; later 1 is enough.
7. CI is green on the uploaded commit. Then tag exactly that commit.
8. `release.yml` builds, builds again on another machine, compares, signs and makes a **draft**. About 25 minutes; longer
   when GitHub has few Macs free.
9. Check the draft. After publishing nothing can be changed.
   - 33 files: 13 installers, and `FILES-`, `UNSIGNED-`, `REPRODUCED-` for 6 systems, `SBOM-`, `SHA256SUMS`
   - `gh attestation verify <file> -R <owner/repo> --source-ref refs/tags/<tag> --deny-self-hosted-runners` for each file
   - Never add, replace or rename a file by hand
10. The owner publishes the draft.
11. Install it on Windows, macOS and Linux and run `bash tests/e2e/verify-install.sh 10` (one package in `new/`;
    9 where there is no certificate). Only on a spare machine: it closes and replaces an installed Node Manager. It checks the
    page, then changes, adds and removes a file and expects red. A mistake found now needs a new version number.

## When something is not green
| Shows | Usual cause |
|---|---|
| Public source red | Repository private, or `LICENSE` changed |
| Commit or GitHub build "Not available" | Not built by `release.yml`, or started from a project folder |
| GitHub build red | Tag, repository or workflow name differs, or the Sigstore root is old |
| Release files open or red | A file was added or replaced by hand |
| This computer red | A file of the installation changed or was added |
| Reproducible Builds open | The `again` job found a difference. Its log names the files |
| Signed commits "Partly" | One of the 20 commits up to the tag came from `git push` |
| "GitHub asks us to wait" | 60 calls an hour for each internet address, about 10 for one check. Not a fault |
| A Mac job waits and is then cancelled | GitHub had no free machine. Run the failed jobs again |

## Found in the rehearsal (fixed)
- The signed list named files that not every kind of package has: `elevate.exe` (Windows setup only) and
  `apparmor-profile` (deb and rpm only). A correct portable app would have shown red.
- electron-builder added `app-update.yml` although auto-update is off. Now `publish: null`, and the release stops if it returns.
- A later unsigned commit on `main` took a point from every installed app. Now the commits up to the installed version count.
- `macos-latest` found no free machine twice. The Mac build runs on `macos-15-intel` and makes both Mac versions.
