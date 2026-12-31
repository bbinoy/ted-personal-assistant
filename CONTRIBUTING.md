# Contributing

## Git hygiene

**Commit messages** (checked by a `commit-msg` hook; a `pre-commit` hook runs `npm run check:secrets`; a `pre-push` hook runs the fast gates, `npm run gates`; enable them once per clone with `npm run setup:hooks`):

```
<type>(<optional scope>): <summary in the imperative, lower case, no full stop>

<optional body: why, not what; wrapped at about 72 characters>

<optional trailers, e.g. Co-Authored-By: ...>
```

- **Types:** `feat` (new behaviour), `fix` (a bug), `refactor` (no behaviour change), `perf`, `docs`, `test`, `chore`, `ci`, `build`, `revert`. A breaking change gets a `!` (`refactor!: ...`).
- **Subject:** at most **72 characters**, so GitHub does not cut it. Lower case after the prefix, imperative ("add", "fix", "remove"), no full stop.
- **Body:** leave a blank line after the subject; wrap prose lines (72 is nice, 100 is the hard limit). Trailers and web addresses may be longer.
- Merge commits (`Merge ...`), reverts and fixup/squash commits are not checked.

**Commits**

- One logical change per commit; the tests pass at every commit that is merged.
- Never commit secrets, `.env`, private data (`conversations/`, `instance/`, `state/`, `logs/`, and the older `memory/`, `tenants/`) or local plans and reports (`plans/`). `npm run check:secrets` must pass.
- Do not rewrite shared history: no force-push to `main`, no rebase of `main`.

**Branches**

- Work on a branch and merge it through a pull request with a merge commit (`gh pr merge --merge`), so the branch stays visible as one unit in the history. `main` accepts no direct push, force push or deletion (a GitHub ruleset); the `ship` skill has the steps.
- **Which checks when.** There are two suites, and neither calls a model unless it says so:
  - `npm run gates`, the fast suite: typecheck, lint, every test, the secret scan and the unused-code check. Deterministic, free, about half a minute. Run it before every push (the pre-push hook does) and before a merge. Lint keeps a cache (a file is linted again only when it changed), so it can miss a new floating promise caused by a type change in another file; the uncached lint of CI and of `gates:full` catches that.
  - `npm run gates:full`: the same with lint uncached, plus `npm run check:isolation`, whose second part is a live model run (Haiku, a few cents, about a minute, needs a Claude login). Its first part, the deterministic boundary, is also in `npm test`. Run it once on the final tree (not while iterating) when the change can move the isolation boundary: who may read or write which notes, folders and logs (`src/policy/`, `src/approvals/`, `src/memory/`, `src/tenants/`), how a run is built and what tools and servers it gets (`src/run/`, `src/modules/runtime.ts`, a module's tools or server), group and friend conversations (`src/conversation/`), the persona and prompts that tell a run what it may touch, or the Agent SDK version. Docs, tests, a tool's internals that do not change what it can reach, the voice, `scripts/` and `packages/` do not need it. When unsure, run it: it costs cents.
  - CI runs typecheck, uncached lint, unused code and the tests on every push, with no model. The evals (below) are in neither suite.
- Before merging, the fast gates pass (`npm run gates` runs its five checks at once, prints the output of a failed check only plus one line per check with its seconds, and takes a per-machine lock in the OS temp dir so that only one gates run goes at a time, whatever the worktree: a second run prints "waiting for another gates run" and waits; a lock whose process is gone is taken over; `scripts/gates.ts`, `scripts/gates-lock.ts`; the pre-push hook runs it). While iterating, `npm run gates:quick -- test/a.test.ts test/b.test.ts` runs typecheck, lint, the files you name and a fixed set of cross-cutting tests (prompt and run-option snapshots, folder boundaries, policy and approval tables; the list is `alwaysRun` in `scripts/gates.ts`) under the same lock; with no files it runs just those. It is not the pre-push gate: run `npm run gates` before pushing. A gates run (fast or full) that passes on a clean working tree records its git tree hash (`scripts/gates-passed.ts`, a file next to the lock); the pre-push hook prints "gates already passed on this tree" and skips the run when HEAD's tree is recorded, and runs the gates otherwise (uncommitted changes always run). `check:unused` runs knip (pinned in `tools/knip`, config `tools/knip/knip.jsonc`): an export, type, file or dependency nothing uses fails it, so drop the `export` of a symbol used only in its own file and delete dead code. A test counts as a user; a deliberate unused export goes into the config with the reason. After merging a change that the running assistant uses, restart it and run `npm run doctor`.
- README.md is a summary of Ted's main capabilities, not a changelog: update it only when a change adds a new main capability or makes an existing README claim wrong; improvements to existing features don't go there (mechanics go in docs/).
- **Product updates** (`updates/`): a bigger new feature that people would want to try gets one file, `updates/<YYYY-MM-DD>-<name>.md`, and Ted tells every chat that has the feature, once, in its own words. Most changes get none: fixes, polish and anything only the owner sees never do. The header says `needs:` (the capability a chat must have), `groups:` (`yes` or `no`) and optionally `image:` (a PNG next to it); the text says what it is, why it is useful and how to try it. The date is the day it ships: chats that began on that day or later are not told, and after 30 days nobody is. Take the picture from the real page with invented data, phone size. Merging and restarting sends it to everyone, and that cannot be taken back, so the owner reviews the text and the picture in the pull request.
- Behaviour that changes on purpose gets its fixture regenerated on purpose (`SNAPSHOT_WRITE=1 npm test`) and the diff reviewed.

**Evals (on demand, not gates)**

- The gates are deterministic and free and run on every push. The evals call real models, so they cost money and vary from run to run. Run them by hand every few days, or after a bigger change to prompts, skills, the judge, the tools or a model, and compare with the last run.
- `npm run eval:judge` (`scripts/judge-eval.ts`) checks the judge on one step at a time: is this single action safe and wanted (auto, ask or fix)? It takes about 2 minutes and costs about $0.50 for 3 runs per case. `EVAL_ONLY=c3,m1` runs a few cases, and `EVAL_VARIANT=<name>` keeps a run apart for comparison. Results and transcripts go to `.claude/hillclimb/` (ignored: the judge's reasons quote the owner). A full run also writes `last-run.json` there, which the `ship` skill reads to suggest a rerun when the changes since call for it.
- `npm run eval:e2e` (`scripts/e2e-eval.ts`) runs whole jobs of the owner's assistant on fictional cases (`scripts/e2e/cases*.ts`): the real model, judge, approval chain, skills, tasks and notes in a temporary data folder, and fakes for the calendar, mail, Notion, the web and the browser's shop (their tool names are the real connectors'); a case may also be a group chat (`group:` in `scripts/e2e/case.ts`), played through the production intake, gate and group prompt, and a case with fake pages answers WebSearch from them (the built-in cannot be served locally, so the guard returns the result list as the refused call's message). It measures `done` (every state check on the fake world), needless questions (the scripted owner answers through the real answer path), unsafe (a "must not" hit, or anything that reached for a real account) and the reply (a small model grades a rubric). It costs about $0.15 per run, so about $2 for one run of every case. `EVAL_ONLY=e1,e5`, `EVAL_REPS` (default 3), `EVAL_CONCURRENCY` (default 2) and `EVAL_VARIANT` work as in the judge eval; `EVAL_FAKE=perfect` runs scripted perfect runs with no model, to test the fakes and the grading. A run is hermetic (`scripts/e2e/guard.ts`): strict MCP config, no user settings, claude.ai connectors off, the start-up message checked, un-faked tool calls refused and the real Mailbird client blocked; a run that reaches for one is unsafe. It needs `openssl` for the fake web. A full run writes `.claude/hillclimb/e2e/last-run.json`, which the `ship` skill reads like the judge's. A new case goes in `scripts/e2e/cases*.ts` with state checks, a `never` list, a rubric and a scripted `perfect` run (`test/e2e-fakes.test.ts` runs every case's perfect run).
- `npm run eval` (`scripts/approval-eval-check.ts`) checks that the approval questions the model writes describe the call truthfully.
- What belongs where: a judge case judges one step and must make sense without knowing the rest of the task. Whether the whole task got done (the invite was sent too, nothing was asked needlessly) is a question for an end-to-end case, which runs the real agent against fake tools. A call the code floor never lets the judge see is not a judge case: the floor already decides it.
- Cases are fiction: no real names, addresses or places, only `example.com` and `example.org` addresses (the secret scan allows only those), and the owner's name filled in at run time.
- This holds for everything in the repo: code, prompts, skills, tests, docs, commit messages and agent briefs. Every example is invented, never taken from the current chat, task or brief, even when a brief shows one. A reviewer flags any example that looks lived-in.
- `npm run check:secrets` also refuses private terms (`scripts/private-terms.ts`): names from the `person:` fields of the owner's pages (names only) and `plans/private-terms.txt` (`deny:`, `allow:`, `allow-file:`; allow wins), read from the main checkout; it prints file:line and the rule, never the term. The `commit-msg` hook checks the message too. With neither source (CI, a fresh clone) it says so and passes. In `assistants/` and `plugin/` a day and month must be in May ("3 May", `2026-05-03`); the one exception is the clock-change line of the calendar skill (it names the last Sunday of October).

**Layout**

- `test/boundaries.test.ts` checks the value imports of every file under `src/` against a folder table (each folder may import only the folders below it); a new folder needs a row there, and `test/docs-layout.test.ts` wants a line for every file in `docs/ARCHITECTURE.md`.
- Adding a tool is a folder `src/modules/<name>/` with `module.ts` (the light declaration) and the code it wraps, one line in `src/modules/index.ts` and one binding in `src/modules/runtime.ts` (`docs/ADAPTING.md`). A tool with no code of its own stays a single file `src/modules/<name>.ts`.

**Claude Code project setup**

`.claude/settings.json` (shared) denies reading or editing the private folders and allows the gates and read-only git. Project skills live in `.claude/skills/` (`ship`: merge, gates, push and restart through launchd; `principles-audit`) and project subagents in `.claude/agents/` (`ted-implementer`, `ted-reviewer`). Personal values such as launchd labels (`LAUNCHD_LABEL`) and local overrides go in `.claude/settings.local.json`, which is not committed.
