---
name: ship
description: Merge a reviewed branch into main, run the gates, push, restart the running assistant through launchd and verify. Use when the owner asks to ship, merge or deploy a branch.
disable-model-invocation: true
---

# Ship a reviewed branch

Labels come from the environment (set them in `.claude/settings.local.json` under `env`, or export them):
`LAUNCHD_LABEL` (the variable `scripts/install-launchd.sh` reads; default `com.$USER.ted-personal-assistant`) and the intake job, which is `${LAUNCHD_LABEL:-com.$USER.ted-personal-assistant}-intake` (see `scripts/install-intake-launchd.sh`).

1. **Check the branch.** `git status` is clean on main; `git log main..<branch>` shows the commits to ship.
2. **Back up before a migration.** If the branch adds a numbered migration step in `src/core/convdb.ts` or `src/core/instancedb.ts`, first back up every database: create a dated folder `state/backup-<date>/` and run `sqlite3 <db> ".backup '<dest>'"` for `instance/instance.db` and every `conversations/*/assistant.db`. Only copy; do not read the data.
3. **Merge.** `git merge --no-ff <branch> -m "Merge: <what changed, one line>"`, with the trailers the session gives. Resolve conflicts by understanding both sides.
4. **Gates on the merged tree:** `npm run gates`, or `npm run gates:full` (adds the live-model isolation check, a few cents) when `git diff --stat main...<branch>` touches what CONTRIBUTING.md "Which checks when" lists, or when no full run has passed since the last such change. Say which you ran and why. A few tests are timing-flaky (packages/speech, search/instancedb timing): re-run the failing file alone to tell a flake from a failure. Never ignore a real failure; if one fails, stop and ask the owner before undoing the merge.
5. **Evals: suggest a rerun when it matters.** The evals are not gates and are not run here (they cost money). Read `.claude/hillclimb/*/last-run.json` (when a suite last ran fully, on which commit, its score) and `git log --stat <commit>..HEAD`. Judge whether the changes since could move what that suite measures: for the judge eval, the judge's prompt or rules, the action text and floor in `src/approvals/` and `src/policy/`, or the judge's model; for an end-to-end suite, the persona, skills, run prompts, tools or the chat model. If so, or if no run is recorded, tell the owner in one line which suite, why, and the rough cost, and offer to run it; otherwise say nothing.
6. **Push.** `git push origin main` (never force).
7. **Restart, only through launchd.** `launchctl kickstart -k gui/$(id -u)/$LAUNCHD_LABEL`, and the same for the intake label. Never start `run.sh` or `src/main.ts` by hand: launchd's KeepAlive would also restart it and two instances would run.
8. **Verify.** `npm run doctor`, and check that exactly one `src/main.ts` process runs (`pgrep -fl src/main.ts`).
9. **Clean up.** `git worktree remove <path>` and `git branch -d <branch>`.
