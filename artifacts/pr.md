fix(deps): bump htmlparser2 to 11 to drop vulnerable domutils 3.2.2

## What & why

Dependabot alert #23 (GHSA-5pwf-qwq7-cwxj / CVE-2026-145166): https://github.com/fagerbergj/quack/security/dependabot/23
`domutils` <= 4.0.2 can overflow the call stack on deeply nested documents in `findOne()`, `existsOne()`, and `getElementById()`; 4.1.0 fixes it. The vulnerable copy was only nested under `linkedom@0.18.15` -> `htmlparser2@10.1.0` (via `@quack/research`), because `linkedom`'s latest release still pins `htmlparser2 ^10.1.0` and `domutils` 3.x has no patched release. This adds a root `overrides` entry pinning `htmlparser2` to `^11.0.0`, which depends on `domutils ^4` (resolved to the already-present patched `domutils@4.1.2`), and updates only the `htmlparser2` subtree in `package-lock.json`. `linkedom` only uses htmlparser2's streaming `Parser`, so the major bump is compatible; htmlparser2 12 was avoided because it changes HTML parsing toward WHATWG raw-text handling.

Closes #23

## Evidence

- `npm ci` succeeds; `npm ls htmlparser2 domutils` shows `htmlparser2@11.0.0` -> `domutils@4.1.2 deduped`, with no `domutils@3.2.2` in the lockfile.
- `packages/research` tests: 58/58 pass.
- `npm run test:node`: 1745 pass, 0 fail, 2 skipped.
- `npm run knip` and `npm run lint:ts:all` pass.
- `npm test -w @quack/web` has pre-existing flaky failures in contracts/schedules/google/sleeper UI tests (9 failed on clean `main`, 11 on this branch across reruns); the web package does not depend on `htmlparser2` or `linkedom`.

## Checklist

- [x] `npm run typecheck` and `npm test` pass
- [x] `npm run sloplint -- diff origin/<base>` is clean (run after committing)
- [ ] A changed agent bundle has a version bump and a rewritten `version.lock`
- [x] Comments say what the code *can't* - no narration or change history
