---
name: ship
description: Ship a reviewed branch to main through a pull request (gates, CI, merge), restart the running assistant through launchd and verify. Use when the owner asks to ship, merge or deploy a branch.
disable-model-invocation: true
---

# Ship a reviewed branch

Labels come from the environment (set them in `.claude/settings.local.json` under `env`, or export them):
`LAUNCHD_LABEL` (the variable `scripts/install-launchd.sh` reads; default `com.$USER.ted-personal-assistant`) and the intake job, which is `${LAUNCHD_LABEL:-com.$USER.ted-personal-assistant}-intake` (see `scripts/install-intake-launchd.sh`).

`main` takes changes only through a pull request (a GitHub ruleset: no direct push, no force push, no deletion), so a branch ships as a PR that is merged with a merge commit. Use `gh` for GitHub.

1. **Check the branch.** `git status` is clean; `git fetch origin` and `git log origin/main..<branch>` shows the commits to ship.
2. **Back up before a migration.** If the branch adds a numbered migration step in `src/core/convdb.ts` or `src/core/instancedb.ts`, first back up every database: create a dated folder `state/backup-<date>/` and run `sqlite3 <db> ".backup '<dest>'"` for `instance/instance.db` and every `conversations/*/assistant.db`. Only copy; do not read the data.
3. **Bring the branch up to date.** On the branch, `git merge origin/main` when main has moved on, so the gates and CI check what main will hold. Resolve conflicts by understanding both sides, and run what each side's tests say about the other.
4. **Gates on the branch:** `npm run gates`, or `npm run gates:full` (adds the live-model isolation check, a few cents) when `git diff --stat origin/main...<branch>` touches what CONTRIBUTING.md "Which checks when" lists, or when no full run has passed since the last such change. Say which you ran and why. A few tests are timing-flaky (packages/speech, search/instancedb timing): re-run the failing file alone to tell a flake from a failure. Never ignore a real failure; if one fails, stop and ask the owner.
5. **Evals: suggest a rerun when it matters.** The evals are not gates and are not run here (they cost money). Read `.claude/hillclimb/*/last-run.json` (when a suite last ran fully, on which commit, its score) and `git log --stat <commit>..HEAD`. Judge whether the changes since could move what that suite measures: for the judge eval, the judge's prompt or rules, the action text and floor in `src/approvals/` and `src/policy/`, or the judge's model; for an end-to-end suite, the persona, skills, run prompts, tools or the chat model. If so, or if no run is recorded, tell the owner in one line which suite, why, and the rough cost, and offer to run it; otherwise say nothing.
6. **Product update: suggest one when it matters.** If the branch brings a bigger new feature that friends or groups would want to try and `updates/` has no file for it, offer the owner to write one (CONTRIBUTING.md "Product updates"). If the branch adds one, set the date in its file name to today and show the owner the text and the picture before the merge: after the restart it goes to every chat that has the feature. Otherwise say nothing.
7. **Pull request, CI, merge.** `git push -u origin <branch>` (never force; the pre-push hook runs the gates, or skips them on a tree that already passed). Open the PR: `gh pr create --base main --head <branch> --title "<what changed, one line>" --body "<why, and the gates run>"`. Wait for CI: `gh pr checks <n> --watch`; a red check is fixed on the branch (pushed, CI again), never skipped. Then `gh pr merge <n> --merge --delete-branch --subject "Merge: <what changed, one line>" --body "<the trailers the session gives>"` (a merge commit, so the branch stays one unit in main's history). If main moved on meanwhile, go back to step 3.
8. **Update the checkout.** `git checkout main && git pull --ff-only` (the running assistant runs from it).
9. **Restart, only through launchd.** `launchctl kickstart -k gui/$(id -u)/$LAUNCHD_LABEL`, and the same for the intake label. Never start `run.sh` or `src/main.ts` by hand: launchd's KeepAlive would also restart it and two instances would run.
10. **Verify.** `npm run doctor`, and check that exactly one `src/main.ts` process runs (`pgrep -fl src/main.ts`).
11. **Clean up.** `git worktree remove <path>` and `git branch -d <branch>` (the PR merge deleted the remote branch).
