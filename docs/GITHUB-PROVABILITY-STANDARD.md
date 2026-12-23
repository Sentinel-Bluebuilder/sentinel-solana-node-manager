# GitHub Provability Standard

Version 1.0, 2026-12-23. For every project that gives people something to run: apps, command-line tools, container images.

**The goal:** anyone can prove that the file they have was built from the public source, by GitHub, and was not changed since.
They need no account with us, no trust in us, and no help from the program they are checking.

**MUST** is required. **SHOULD** is expected; a project that does not do it says so and why.

## The five links
A chain is proven only when every link holds.

| Link | Claim | Proof |
|---|---|---|
| 1. Source | The code is public and is ours | Public repository with a fixed repository id, exact `LICENSE` |
| 2. Commit | This version is this commit | The release tag, the signed build statement and the program name the same commit |
| 3. Build | GitHub built it, not a person's computer | Signed statement: our repository, our workflow, this tag, a GitHub-hosted machine |
| 4. Release | The download is what was built | Every release file has its SHA-256 in that statement |
| 5. Computer | The installed files are what was released | Every installed file equals a signed list |

## Requirements

### Source
- **S1 MUST:** the repository is public and has a licence file.
- **S2 MUST:** every commit that leads to a release is signed. GitHub shows it as "Verified". At least the last 20 are checked.
- **S3 SHOULD:** a repository rule "Require signed commits" on `main`, so an unsigned push is refused.
- **S4 MUST:** no secret and no personal e-mail address in any file or commit.

### Build
- **B1 MUST:** release files are built only by a workflow in the same repository, started by the version tag.
- **B2 MUST:** only GitHub-hosted machines. Never a self-hosted runner.
- **B3 MUST:** the job that signs is separate. It alone has `id-token: write` and `attestations: write`, and it runs no project code.
- **B4 MUST:** every action is pinned to a full commit SHA, and packages install from the lock file.
- **B5 MUST:** the tag and the version inside the project agree, or the build stops.
- **B6 SHOULD:** the commit is built twice on separate machines and every file compared **before** code signing. A
  difference stops the release. The result is signed with the release.

### Release
- **R1 MUST:** one attestation (`actions/attest`) covers every release file, lists included.
- **R2 MUST:** immutable releases are on before the first release. They do not protect older releases.
- **R3 MUST:** the workflow makes a draft with all files. A person checks it and publishes it.
- **R4 MUST:** no file is ever added, replaced or renamed by hand. A mistake gets a new version number.
- **R5 MUST:** the release holds `SHA256SUMS` and a parts list (SPDX).
- **R6 SHOULD:** programs carry a certificate the system knows: Windows code signing, Apple Developer ID with notarization.
- **R7 MUST for installed apps:** a signed list with the SHA-256 of every installed file, for each system and processor.

### Checking
- **C1 MUST:** the project publishes commands that prove a download without using our program (below).
- **C2 SHOULD:** the app has a page that checks all five links on the user's own computer.
- **C3 MUST:** such a page is honest:
  - green only for something checked now, or in a last check shown with its age
  - missing proof is grey, a check that could not finish is "not checked", a contradiction is red
  - a rate limit or no internet is never a pass and never a failure
  - it says that a program checking itself is not independent proof
- **C4 MUST:** the check pins repository id, workflow file, tag and "GitHub-hosted". A valid signature from another repository
  is worth nothing.

### Before every release
- **T1 MUST:** install the published files on clean machines, one for each system, and check all five links.
- **T2 MUST:** change, add and remove one file. Each must turn link 5 red.
- **T3 SHOULD:** update from the previous version and check again. Leftover files show up only there.

## Levels
A project states its level. A higher level includes the lower ones.

| Level | Name | Needs | What a user can prove |
|---|---|---|---|
| 0 | Open | S1, S4 | The code can be read. Nothing about the download |
| 1 | Built in public | + B1 to B5, R1, R3 to R5, C1 | This download came from this commit, built by GitHub |
| 2 | Locked | + S2, R2, C4 | It also cannot be changed after publishing, and each commit is verified |
| 3 | Proven | + B6, R7, C2, C3, T1, T2 | A second build gave the same files, and the installed copy is checked |

R6 is stated next to the level ("Level 3, no Apple certificate"), because it costs money and proves the company, not the source.

## What applies to what
| Kind of project | R7, C2, T2 (installed files) | Notes |
|---|---|---|
| Desktop app | Yes | All five links |
| Command-line tool | Only if it installs more than one file | One file: its SHA-256 is link 5 |
| Container image | No | Attest the image digest. People pull by digest, not by tag |
| Package (npm and similar) | No | Publish from the workflow with the registry's own provenance |
| Website or server | Not covered | Nobody outside can see which code a server runs. Do not claim otherwise |

## Prove a download yourself
Needs the [GitHub command-line tool](https://cli.github.com/). Replace the words in capitals.

```bash
# Built by GitHub, from this repository, this workflow and this tag
gh attestation verify FILE --repo OWNER/REPO \
  --signer-workflow OWNER/REPO/.github/workflows/release.yml \
  --source-ref refs/tags/TAG --deny-self-hosted-runners

# The release is locked, and this file is one of its files
gh release verify TAG --repo OWNER/REPO
gh release verify-asset TAG FILE --repo OWNER/REPO

# The file is complete
sha256sum -c --ignore-missing SHA256SUMS

# The last 20 commits of this version are verified
gh api "repos/OWNER/REPO/commits?sha=TAG&per_page=20" --jq '[.[].commit.verification.verified] | all'
```

The first three print nothing or a success line and end with code 0. Any error means: do not use the file.

## What this does not prove
- **That the code is good or safe.** It proves where a file comes from. Someone still has to read the code.
- **Who typed a commit.** A commit signed by GitHub proves the account, not the person at the keyboard.
- **That the account is safe.** Someone who controls the owner's account can publish a perfect-looking release. Two-factor
  sign-in and few owners matter as much as this document.
- **Anything without GitHub.** The statement trusts GitHub's build machines and Sigstore's public log.
- **SLSA Build Level 3.** Attestations alone give Level 2. Level 3 also needs the build isolated in a reusable workflow.

## Words we may and may not use
| Say | Only when | Never |
|---|---|---|
| "Built by GitHub from public source" | Level 1 | for a file built on someone's computer |
| "Reproducible" | B6 passed for this release | "should be reproducible" |
| "Signed" | say what signed it: GitHub's build statement, or a code certificate | "signed" alone |
| "Verified" | the check ran and passed | for "not checked" |
| "Open source" | the licence meets the Open Source Definition | for the Sentinel dVPN License: say "public source" |

## Bring a project up to this standard
1. Turn on immutable releases: `gh api -X PUT repos/OWNER/REPO/immutable-releases`.
2. Copy `.github/workflows/release.yml` from this repository and change the build steps. Keep the separate signing job.
3. Take `tools/release-files.mjs` (list of installed files) and `tools/compare-builds.mjs` (second build). List the app
   **before and after** code signing: a certificate signature carries its time, so signed builds always differ.
4. Upload with `tools/publish-public.mjs` instead of `git push`. GitHub signs those commits, so there is no key to keep.
5. Rehearse in a test repository first. A published release cannot be corrected.
6. Put the commands above and the level in the README.

Traps found in our own rehearsal:
- a signed list may name only files that **every** kind of package installs
- packaging tools add files late; compare a real installed copy with the list, not the build folder
- count signed commits up to the installed version, or a later unsigned commit spoils old copies

## Check sheet
Copy it into the release notes draft and fill it in.

```text
Project / version / tag:                     Level claimed:
[ ] S1 public, licence      [ ] S2 signed commits     [ ] S4 no secrets, no e-mail
[ ] B1 workflow from tag    [ ] B2 hosted machines    [ ] B3 separate signing job
[ ] B4 pinned               [ ] B5 version = tag      [ ] B6 built twice, equal
[ ] R1 all files attested   [ ] R2 immutable on       [ ] R3 draft checked
[ ] R5 SHA256SUMS + SPDX    [ ] R6 certificates: ____ [ ] R7 installed-file list
[ ] C1 commands tried by someone else                 [ ] T1 clean machines: ____
[ ] T2 changed / added / removed file is red          [ ] T3 update from: ____
Not met, and why:
```

## Where Sentinel Node Manager stands (2026-12-23)
- **Published today (v0.3.3): Level 0.** Built before this pipeline, so it has no signed statement. That cannot be added later.
- **Next release: built for Level 3.** Rehearsed in a test repository: all five links held in the installed apps on Windows,
  macOS and Linux. Still open: no real Windows or Apple certificate.

How this project does it: `docs/GITHUB-VERIFY.md` (the page) and `docs/RELEASE-100-PERCENT.md` (release steps).
In the public repository, the new release workflow, the tools named above and the release steps arrive with that next release.

## Sources
- [SLSA v1.2 build levels](https://slsa.dev/spec/v1.2/build-track-basics)
- [GitHub artifact attestations](https://docs.github.com/en/actions/concepts/security/artifact-attestations) and [SLSA Level 3 with reusable workflows](https://docs.github.com/actions/security-guides/using-artifact-attestations-and-reusable-workflows-to-achieve-slsa-v1-build-level-3)
- [Immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases) and [verifying a release](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/verifying-the-integrity-of-a-release)
- [Commit signature verification](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification) and [repository rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
- [Reproducible Builds definition](https://reproducible-builds.org/docs/definition/), [Sigstore](https://docs.sigstore.dev/), [SPDX](https://spdx.dev/), [Open Source Definition](https://opensource.org/osd)
