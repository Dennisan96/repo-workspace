# Product backlog

The first release should let an engineer investigate a repository, draft and revise a technical proposal, and send a committed version to a teammate for review. **DOC-01, copy a revision for Google Docs, is the first priority.** Independent items can proceed in parallel.

## Feature queue

An item is **Ready** when its dependencies are Done and it has no assignment. A dash means it can start independently. The assignment log below records ownership and progress. Keep task IDs stable so worktrees, reviews, and follow-ups can refer to them.

| ID | Deliverable | Depends on | Acceptance |
| --- | --- | --- | --- |
| DOC-01 | Copy a committed version for Google Docs | — | Copy a chosen committed revision, then paste it into a Google Doc using the ordinary Paste action. Headings, lists, tables, code, captioned diagrams, and the source revision remain readable. Pending edits stay local. The author shares through Google Docs and the teammate can comment there. Paste a later revision into a new Doc and verify the earlier Doc retains its comments. The workspace needs no Google credentials. |
| DOC-02 | Open, save, and find repository Markdown documents | — | Open an existing `docs/*.md`, propose and commit edits, and explicitly save the result back to its path. Reopen by filename or title from a fresh session. Preserve editable diagram IDs. If Git or another editor changes the file, show both versions and let the author reconcile them before saving. |
| DOC-03 | Attach code evidence to design claims | — | Attach a file, line range, or symbol to a question and cite it from a document. A reviewer can open the relevant code at the revision the agent inspected even after the branch advances. Distinguish working-copy evidence, verified current behavior, and proposed changes. If a source is unavailable, show what was cited. |
| DOC-04 | Edit prose and diagram labels in place | — | Select a sentence and type its replacement, or rename a box or arrow where it appears. Undo the local edit and review the result as a suggestion. When human and agent edits overlap, retain both drafts and let the author choose what to commit. |
| DOC-05 | Move nodes in authored diagrams | — | Drag a node in an ordinary document diagram, preview or undo the move, then commit and reopen it. Edges follow the node, and existing comment anchors keep their identity. Verify a human move alongside an agent label change and an overlapping layout change. |
| AGENT-01 | Show effective session settings and turn state | — | See the repository, harness, active model, and native permission mode. Change a supported mode from the composer and show the value the harness confirms. During a turn, distinguish running, awaiting the author, failed, and ready for document review. Exercise native approval and denial on both harnesses. |
| AGENT-02 | Recover interrupted work and retry safely | — | Exercise stop, approval, denial, sign-in failure, disconnection, and retry during a document session. Reopen with the draft, queued references, and staged edits intact. Resume the intended conversation and verify that retrying a tool call cannot apply the same proposal twice. |
| AGENT-03 | Continue in the original harness and return | DOC-02 | From the app, continue the saved provider conversation in the selected repo using a supported native action or resume command. Make the committed design available by file path. Reopen the same conversation in the app and verify its identity. Explain recovery when the provider cannot resume it or another client still owns it. |
| AGENT-04 | Make subagents discoverable from the parent chat | — | Show each child’s name, task, running or completed state, and need for input, including while the author reads the document. Selecting a child opens its transcript and returning preserves the author’s place. Verify with Codex and Claude Code. Prioritize status and attention first, then transcript navigation. |
| REL-01 | Install, upgrade, and recover on a clean Mac | — | Install the packaged app on a clean machine, select a repository, and diagnose a missing or signed-out harness. Upgrade an installation containing a document, pending suggestions, and chat history. Verify recovery after interruption and exercise signing and notarization for the distributable build. |
| REL-02 | Qualify the pilot on both real harnesses | DOC-01 through DOC-05, AGENT-01 through AGENT-03, REL-01 | Using authenticated Codex and Claude Code separately, draft a cited design with a diagram, make concurrent human and agent edits, interrupt and resume, export, have a reviewer comment, and reopen the design the next day. Record app and harness versions, results, and outstanding gaps. Authenticated Claude generation is an open release check. |
| DOC-06 | Review a draft against the team’s design template | After the pilot (REL-02) | Select the team’s template and run a review on a draft with a missing tradeoff or rollout decision. Each finding points to the requirement and a relevant passage or insertion point. The author can discuss, dismiss, or address it through the existing review flow. |

## How agents take work

The central agent maintains the assignment log in the primary checkout of `main`. Agents in linked worktrees consult that copy for current ownership. Use `git worktree list` to locate it.

1. **Claim one Ready item.** Send the central agent the task ID, agent or chat identifier, intended file or interface scope, proposed branch, and absolute worktree path. The central agent checks dependencies and overlapping assignments, records one owner as **Claimed**, and acknowledges the claim. If two agents request the same task, only the recorded owner starts it.
2. **Work in a task worktree.** Create it from the agreed base, for example `git worktree add -b codex/doc-01 /tmp/repo-workspace-doc-01 main`. Report the actual path, branch, and base SHA. Mark the task **In progress**. Send updates at a meaningful milestone or when blocked. Include what works, evidence so far, and the next step or decision needed. The central agent records dated updates below. A **Blocked** task keeps its owner until explicitly released or reassigned.
3. **Hand off one exact commit for review.** The worker commits the changes on the task branch and reports the head SHA, relevant diff, checks run and outcomes, visual evidence for UI work, and gaps. The central agent records **In review** and a reviewer. Follow the [repository verification instructions](AGENTS.md#verify-before-finishing).
4. **Integrate through the central agent.** Review the diff from the recorded base to the submitted SHA against the acceptance criteria. For **Changes requested**, record the findings and return the task to its owner. Review the revised SHA before integrating. Only the central agent applies the approved changes to `main`, verifies the combined workflow, records the integrated SHA and checks, and marks the task **Done**. If verification fails, record the failure and reopen the assignment.

## Assignment log

### DOC-01 · Merged, Google reviewer check open

- Owner: `doc01_export`. Reviewer: primary agent.
- Branch: `codex/doc-01-google-docs` in `/private/tmp/repo-workspace-doc-01`. Base: `937e1be`.
- Scope: Copy a selected committed revision with formatting, captioned diagrams, and source revision for the author to paste into Google Docs.
- 2026-11-29 · User approved. Primary agent assigned the export UI, conversion, provider integration, and tests.
- 2026-11-29 · User chose clipboard handoff to avoid Google authentication in the workspace. Owner redirected to implement and verify copy and paste.
- 2026-11-29 · Submitted `9133dd3`. Primary agent reviewed revision isolation, browser and macOS clipboard formats, and the pasted diagram. A disposable workspace is available for the signed-in Google Docs check.
- 2026-11-29 · Author confirmed the live paste worked. Changes requested: give Export a visible toolbar label. Independent QA will check the integrated workflows.
- 2026-11-29 · Reviewed `c8534ca` with the visible Export label and merged as `a1a55c3`. All 74 integrated tests passed. Independent QA reproduced toolbar clipping with pending changes, shared comments, and unsent feedback. Follow-up assigned to the export owner on `codex/export-toolbar-fit` in `/private/tmp/repo-workspace-export-toolbar-fit`, based on `a1a55c3`.
- 2026-11-29 · Reviewed toolbar fix `aa69d27` and merged as `77d3a54`. Independent QA verified all busy-toolbar actions at eight widths from 320 to 1440 px, ordinary rich paste, separate PNG paste, and version history on merged main. The author confirmed live Google Docs paste. A second-account check for comment retention across two separate Google Docs remains open.
- 2026-11-29 · Reviewed compact navigation fix `e02966a` and merged as `0c6e8b8`. With sessions expanded at 320 px, QA could close the document, reopen it, and export the selected revision. Final `npm test` passed 43 UI, 3 browser-bridge, and 29 Rust tests.

### DOC-03 · Done

- Owner: `doc03_evidence`. Reviewer: primary agent.
- Branch: `codex/doc-03-code-evidence` in `/private/tmp/repo-workspace-doc-03`. Base: `937e1be`.
- Scope: Attach revision-aware repository evidence to chat and cite it in a document.
- 2026-11-29 · User approved. Primary agent assigned evidence capture, citations, source inspection, and tests.
- 2026-11-29 · Submitted `9cfdd81`. Reviewed the Git snapshot and working-copy behavior, including the requested fix for a moved session folder. The branch passed all 72 tests and an authenticated Codex citation check.
- 2026-11-29 · Integrated as `38e0a9e`. Independent Chrome QA reopened the inspected Git lines and working-copy capture after two subsequent commits and after moving the repository. The exported design kept the source path, symbol, line range, and revision readable. All 74 combined tests passed.

### DOC-02 · Done

- Owner: `repo_markdown`. Reviewer: primary agent.
- Branch: `codex/doc-02-repo-markdown` in `/private/tmp/repo-workspace-doc-02`. Base: `181772c`.
- 2026-11-29 · Approved and assigned repository Markdown discovery, open, explicit save, external-edit reconciliation, and fresh-chat reopen.
- 2026-11-29 · Primary reviewer exercised import and conflict resolution in Chrome. A second disk edit during manual reconciliation refreshed the comparison, retained the draft, and required an explicit save.
- 2026-11-29 · Reviewed `3d6e295` and merged as `d209206`. In Chrome, opened an existing file by title, committed an agent prose edit and a human arrow rename together, confirmed the original file stayed untouched until Save, then reopened it by filename in a fresh chat. The arrow retained its ID and supported comments. A sibling file stayed byte-for-byte identical.
- 2026-11-29 · Reviewed toolbar regression check `792bd1d` and merged as `6d1cf12`. Inspected the 390 px layout with version history open. The combined `npm test` run passed 44 UI, 4 browser bridge, and 31 Rust tests.

### DOC-04 · Done

- Owner: `inline_edit`. Reviewer: primary agent.
- Branch: `codex/doc-04-inline-edit` in `/private/tmp/repo-workspace-doc-04`. Base: `181772c`.
- 2026-11-29 · Approved and assigned direct prose and diagram label editing, undo, and overlapping suggestion review.
- 2026-11-29 · Reviewed `833f251`. Requested a readable label summary for the pending suggestion beneath the live diagram. Checked selection mapping for formatted prose and the upgrade behavior of previously accepted change indexes.
- 2026-11-29 · Reviewed `10a8f47` and merged as `e2c3e5f`. Chrome checks covered typing and undo on formatted prose, renaming a box or arrow, preserving competing drafts for the same label, and excluding unrelated accepted changes from an explicitly scoped commit. On merged main, a simulated Codex turn held the document open while the reviewer renamed an arrow. The agent staged its prose change through the real artifact MCP server and both changes survived save and reopen.

### AGENT-01 and AGENT-02 · Done for the foundation milestone

- Foundation coordinator and integration reviewer: harness architecture chat, branch `codex/harness-foundation` in `/private/tmp/rw-harness-foundation`. Base `8918c76`.
- 2026-11-29 · User approved the shared Rust session service for desktop and web, durable recovery, and qualification on both harnesses. Provider adapters and fixture tests are assigned to `providers` on `codex/harness-providers` in `/private/tmp/rw-harness-providers`. Session ownership and persistence are assigned to `runtime` on `codex/harness-runtime` in `/private/tmp/rw-harness-runtime`. Chat UI and client contract tests are assigned to `client` on `codex/harness-client` in `/private/tmp/rw-harness-client`. All three start at `8918c76`. The coordinator integrates the shared browser host and verifies both entry points. DOC-02 and DOC-04 keep their existing owners.

- 2026-11-29 · Reviewed provider adapters through `bff6a6d`, session ownership through `501c485`, and the two clients through `4296d1c`. The combined branch at `b73faf3` passed 50 UI, 5 browser bridge, and 44 Rust checks. Signed-in Codex staged a cited document that the author could commit and reopen. The installed, signed-out Claude CLI preserved the exact unsent draft.
- 2026-11-29 · Changes requested after two-tab review. `client` owns stale folder selection and already-answered approvals on `codex/harness-client-hardening` in `/private/tmp/rw-harness-client-hardening`. `providers` owns first-turn identity following a definite rejection on `codex/harness-identity-fix` in `/private/tmp/rw-harness-identity-fix`. Both start at `b73faf3`. `runtime` is checking the native macOS window on `codex/harness-desktop-qa` in `/private/tmp/rw-harness-desktop-qa` from `219de69`.

- 2026-11-29 · Reviewed and integrated `7c44162` for provisional native identity. `providers` is qualifying explicit recovery from uncertain delivery on `codex/harness-reconcile` in `/private/tmp/rw-harness-reconcile` from that commit. Native QA restored the pending review, draft, and reference after relaunch. `runtime` owns a quit-confirmation correction on `codex/harness-desktop-close` in `/private/tmp/rw-harness-desktop-close` from `b73faf3`. The coordinator verified that an abruptly terminated host loses its document-tool access before another host starts.

- 2026-11-29 · Integrated folder and approval fixes from `3a41e9d` and native quit handling from `e81c2fd` in the foundation worktree. `client` owns the final adapter extension check on `codex/harness-contract` in `/private/tmp/rw-harness-contract` from `7c44162`. The coordinator and native reviewer exercised signed-in Codex in Chrome and the macOS app. A real native command approval survived browser refresh, accepted both denial and approval in separate turns, and a stopped conversation resumed with its original ID.

- 2026-11-29 · Reviewed `b7c4e94` for the adapter contract and test-only third harness, `c593152` for uncertain delivery, and `b57310a` for the stale-folder recovery control. Integrated in `07e3a89`, with the combined recovery assertion in `b216dfe`. On merged main, `npm test` passed all 52 UI, 5 browser bridge, and 52 Rust tests. Real browser checks covered the original transcript before an explicit resend, two-tab ownership, recovery after host loss, and a diagram preview timing out after the last tab closed.
- 2026-11-29 · Signed-in Codex 0.166.0 staged documents in the native Mac app and in Chrome. The browser accepted a cited proposal into one revision and reopened it. The native Mac window exercised approval, denial, quit, draft and reference recovery, and proposal deduplication with a Claude protocol fixture. Signed-out Claude 2.1.332 preserved the unsent draft. The author approved fixture coverage for this milestone. Authenticated Claude generation remains a REL-02 release check.

- 2026-11-29 · On the merged application at `07e3a89`, the native macOS folder picker opened a disposable repository. Signed-in Codex staged “Final desktop check” in one document-tool call. Applying the proposal in the desktop window produced Version 2 with zero pending changes. The final `b216dfe` integration changed one test assertion only.

```text
<task ID> · <status>
Owner / reviewer:
Branch / absolute worktree:
Base SHA / submitted SHA / integrated SHA:
Scope:
YYYY-MM-DD · <agent> · <progress, evidence, and next step or blocker>
YYYY-MM-DD · <reviewer> · <decision, reviewed SHA, verification, and remaining gaps>
```
