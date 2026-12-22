fix(deps): bump htmlparser2 to 11 via override, clearing domutils 3.2.2 (alert #26)

## What & why

Fixes Dependabot alert #26 (GHSA-42h4-gpjh-8xhf / CVE-2026-145165, high): the vulnerable `domutils@3.2.2` was nested under `htmlparser2@10.1.0`, reached only via `packages/research → linkedom@0.18.15 → htmlparser2@^10.1.0 → domutils@^3.2.2` (the top-level `domutils@4.1.2` via `css-select@7` was already patched). There is no fix for domutils 3.x and linkedom 0.18.15 (latest) still pins `htmlparser2@^10.1.0`, so the root `package.json` now overrides `htmlparser2` to `^11.0.0` — htmlparser2 is only consumed by linkedom, so the override is effectively scoped. htmlparser2 11 bumps domutils to `^4.0.0` (resolves to patched 4.1.2); its only API removal is the deprecated `parseDOM`, which linkedom does not use (it uses the `Parser` event API only). The lockfile change is surgical: only the htmlparser2 subtree (11.0.0, nested entities 8.1.0, nested domhandler 5 / domelementtype 2 / dom-serializer 2 / domutils 3.2.2 removed).

Closes #

## Evidence

- `npm ci` installs cleanly; `npm ls domutils htmlparser2` shows a single deduped `domutils@4.1.2` under `htmlparser2@11.0.0`.
- `packages/research` tests: 58 pass (covers `htmlToText`, Readability extraction, and `web_fetch`).
- `npm run test:node`: 1744 pass; one `packages/github` pr-rubric test timed out under full-suite load and passes on re-run (5.4s), unrelated to this change.
- `npm test -w @quack/web`: pre-existing failures in Google/contracts/schedules/models tests. The web package does not depend on htmlparser2 or linkedom, and no web lockfile entries changed.

## Checklist

- [ ] `npm run typecheck` and `npm test` pass
- [x] `npm run sloplint -- diff origin/<base>` is clean (run after committing)
- [ ] A changed agent bundle has a version bump and a rewritten `version.lock`
- [ ] Comments say what the code *can't* - no narration or change history
