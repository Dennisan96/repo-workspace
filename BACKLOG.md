# Product backlog

The live product backlog, dependencies, assignments, and review handoffs are tracked in **GitHub Issues**:

- Tracker: `https://github.com/Dennisan96/repo-workspace/issues`
- List ready work: `gh issue list --label status:ready`
- List active work: `gh issue list --label status:in-progress`
- Inspect an item: `gh issue view <number>`

The first release goal remains the same: let an engineer investigate a repository, draft and revise a technical proposal, and send a committed version to a teammate for review.

## Labels

- **Workflow state:** `status:ready`, `status:blocked`, `status:in-progress`, `status:in-review`, `status:changes-requested`, `approved`
- **Area:** `area:architecture` (`ARCH-*`), `area:document` (`DOC-*`), `area:agent` (`AGENT-*`, `UX-*`), `area:release` (`REL-*`)
- **Priority:** `priority:high`, `priority:medium`, `priority:low`

## How agents take work

The primary agent acts as the engineering manager and coordinates multi-agent execution through GitHub Issues so linked worktrees share one live source of truth without committing coordination churn to `main`.

1. **Recommend and get approval.** Pick an unblocked `status:ready` issue, recommend it to the user, and wait for confirmation before starting. Once approved, add the `approved` label.
2. **Claim and assign in a task worktree.** Swap `status:ready` → `status:in-progress` and post a claim comment containing:
   - Owner / agent role
   - Intended file or interface scope
   - Branch name, absolute worktree path, and base SHA
3. **Hand off one exact commit for review.** Commit on the task branch, swap `status:in-progress` → `status:in-review`, and comment with:
   - Head SHA and summary of diff
   - Exact verification commands run and outcomes (following [AGENTS.md](AGENTS.md#verify-before-finishing))
   - Workflow exercised, visual evidence/description for UI changes, and any coverage gaps
4. **Review and integrate through the primary agent.**
   - If rework is needed, swap `status:in-review` → `status:changes-requested` and post the concrete findings.
   - Once approved and verified on merged `main`, comment with the integrated SHA and verification summary, then close the issue (`gh issue close <number>`). Update any newly unblocked issues from `status:blocked` → `status:ready`.

## Completed archive (pre-GitHub migration)

Historical record of items completed before moving the live backlog to GitHub Issues:

- **DOC-01 · Core merged (`a1a55c3`, `77d3a54`, `0c6e8b8`)** — Copy a selected committed revision with formatting, captioned diagrams, and source revision for Google Docs. Verified busy-toolbar layout at 320–1440 px, ordinary rich paste, separate PNG paste, version history, and compact navigation. Remaining two-account Google reviewer check moved to GitHub Issue `#1`.
- **DOC-02 · Done (`d209206`, `6d1cf12`)** — Repository Markdown discovery, open, explicit save, external-edit reconciliation, and fresh-chat reopen. Verified combined agent prose edit + human arrow rename with preserved diagram IDs and 390 px layout with version history open.
- **DOC-03 · Done (`38e0a9e`)** — Revision-aware repository code evidence attachment, citations, and fallback snapshots when the original file or repo folder moves. Verified with Git commits, moved repo, exported design, and authenticated Codex citation check.
- **DOC-04 · Done (`e2c3e5f`)** — Direct prose and diagram label editing in place, undo, competing-draft preservation, and explicitly scoped commits. Verified concurrent human arrow rename alongside live MCP prose staging.
- **AGENT-01 & AGENT-02 · Done for the foundation milestone (`07e3a89`, `b216dfe`, `0df7cb2`)** — Shared extensible Rust harness service for macOS and web, two-tab ownership, approval/denial, quit handling, stale-folder recovery, uncertain-delivery handling, and proposal deduplication. Passed 52 UI, 5 browser bridge, and 52 Rust tests plus signed-in Codex desktop/Chrome checks and Claude protocol fixture checks. Authenticated Claude generation remains tracked in GitHub Issue `#8` (`REL-02`).
