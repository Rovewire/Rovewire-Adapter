# Contributing to the DSH adapter

## Engineering Conventions

- Use English for source code, comments, documentation, pull requests, and atomic Conventional Commits.
- Name branches after a functional goal with a `feat/`, `fix/`, `docs/`, or `chore/` prefix.
- Integrate changes through reviewed pull requests using merge commits.
- Sign off each commit with the Developer Certificate of Origin (`git commit -s`).
- Never commit credentials, machine-local paths, or internal working notes.

## Local Verification

Run the following from `packages/dsh` with Node.js `>=22.14.0` and npm.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Use [the packaging guide](RELEASING.md) to check the desktop and Android targets separately. Only the Android target requires the NDK and a built probe.
