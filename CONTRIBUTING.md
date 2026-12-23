# Contributing

Bug reports, ideas, translations and code are welcome.

## Before you start
- **Security problem?** Do not write the details in an issue. Follow [SECURITY.md](SECURITY.md).
- **Bug or idea?** Open an issue with one of the forms. Search first: it may be known already.
- **Larger code change?** Open an issue before you write it, so nobody works for nothing.

Never post a recovery phrase, a private key, a key file or an SSH password. Nobody from this project will ask for one.

## Set up
Needs Node.js 22.12 or later and npm 10 or later. To run nodes on your own computer you also need Docker.

```bash
npm ci
npm run dev
```

## Before you open a pull request
```bash
npm run typecheck
npm run test:unit
npm run build
```

The same checks run on the pull request.

- One subject for each pull request, and a test for each fix or new function.
- Follow the style of the code around it: single quotes, semicolons, 2 spaces, UTF-8, LF line ends.
- Text on a screen goes into every language file in `src/renderer/src/i18n/locales/`. See [docs/LANGUAGES.md](docs/LANGUAGES.md).
- No secrets and no personal e-mail address in files or commits. GitHub can
  [hide yours](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address).
- Sign your commits if you can. Release commits must be signed: [docs/GITHUB-PROVABILITY-STANDARD.md](docs/GITHUB-PROVABILITY-STANDARD.md).

## What happens to your change
Development takes place in a private repository and is published here. An accepted change is added there and appears here
with the next update, so your pull request may be closed instead of merged. That does not mean it was refused; we say so in it.

## Licence
This is public source under the [Sentinel dVPN License](LICENSE). Read it before you reuse or contribute code.
Under [GitHub's terms](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#6-contributions-under-repository-license),
what you contribute here comes under the licence of this repository. Send only work that is yours to give, and name the source
and licence of anything that is not.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
