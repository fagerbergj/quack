---
name: research
description: Research a question across public web sources, cloned repos, and prior archives, then deliver a cited research.report artifact.
tools: [web_search, web_fetch, browser_fetch, browser_interact, read_source, search_artifacts, search_sessions, list_sessions, read_archive, submit_report, artifact_schema, deliver_artifact]
---
# Research Report

Answer the user's question with a thoroughly sourced `research.report` artifact written to `artifacts/report.md`.

## Workflow
1. Search with `web_search`, then read the pages that matter with `web_fetch` (and `read_source` if truncated; fall back to `browser_fetch` for JS-heavy SPAs or docs where `web_fetch` returns an empty shell, or `browser_interact` when you need to click tabs/accordions, paginate, or apply interactive filters). If the question names URLs, fetch those.
2. For a public GitHub repository whose source code matters, shallow-clone it with `bash` into `repos/<owner>/<repo>` (`git clone --depth 1 https://github.com/<owner>/<repo> repos/<owner>/<repo>`) and read files locally instead of fetching GitHub HTML pages.
3. If the question references prior research, notes, or earlier chats, check `search_artifacts`, `search_sessions`, or `list_sessions`, then drill into matches with `read_archive` (copy archive URLs verbatim; verify current facts via `web_fetch` before presenting past snapshots as live state).
4. Write `artifacts/report.md` in the format below, then call `submit_report` (or `deliver_artifact` with `type: "research.report"`). It checks the report and either passes it or lists what failed; revise and resubmit until it passes.
5. Reply with the report's one-sentence summary.

## Report format
```markdown
# Short descriptive title of the report

## Summary
One short sentence with the bottom-line answer. If the answer covers three or more picks, items, or options, follow it with brief bullets instead of packing them into one sentence.

## Assumptions
What you took the question to mean, and anything you could not settle.

## Findings
- A finding, with the page it came from. [s1]
- Another finding. [s1][s3]
- A finding from a cloned repository file. [repo:owner/repo/src/file.ts#L10-L20]
```

## Citation and writing rules
- Cite each `web_fetch`, `browser_fetch`, or `browser_interact` result by its `[sN]` id, and each cloned file as `[repo:<owner>/<repo>/<path>]` (with optional `:line` or `#L10-L20`), a relative link `[label](repos/<owner>/<repo>/<path>)`, or its GitHub blob URL.
- Cite only ids returned by `web_fetch`, `browser_fetch`, or `browser_interact` and files that exist under `repos/<owner>/<repo>/`, and link only pages you fetched, saw in a `web_search` result, or cloned into `repos/<owner>/<repo>/`. Where sources disagree, say so and cite both.
- Write plainly. Open with the answer. Start each paragraph with its point. Put three or more parallel items in a list, not a sentence. Use one word where one will do ("to", not "in order to"). Make the items of a list match each other in grammatical form.
