# Think through the goal before coding

Start with the user's goal and the outcome that would make the work complete. Before editing, trace the current behavior, identify the cause, and decide how you will verify the full workflow. Let that outcome guide what you build and when the work is done.

Look for ways to simplify the code you touch. Reuse existing behavior and remove duplication when you can preserve current behavior and guard against regressions. Keep unrelated refactors outside the task.

# Coordinate parallel work in Git

The primary agent acts as the engineering manager. The live backlog, dependencies, ownership, and review handoffs live in GitHub Issues (`gh issue list` / `gh issue view`, see `BACKLOG.md` for labels and workflow). Before starting a backlog item, recommend a specific `status:ready` GitHub issue and wait for the user's confirmation (mark it `approved`). Once approved, delegate one independently testable feature to each implementation subagent using GPT-6.2 Sol (`gpt-6.2-sol`) with high reasoning effort. Pass the issue number, acceptance criteria, and relevant context in the assignment. The primary agent writes feature code only for exceptionally difficult work or to correct a concrete issue found during branch review.

Give each subagent that edits the app its own Git worktree and branch. Agree on the files or interfaces it owns before it starts, update the issue to `status:in-progress`, and record the owner, branch, worktree path, base SHA, and owned scope as an issue comment (do not commit live coordination logs to `main`). Have the subagent commit its changes and report what it verified. Review each branch (`status:in-review` / `status:changes-requested`), integrate reviewed branches onto a dedicated feature or integration branch, open a Pull Request against `main` for review and CI checks, verify the combined workflow in the running app, merge cleanly into `origin/main` (then fast-forward local `main`), and close the issue with the integrated SHA and verification summary. Do not land unreviewed local merges directly onto `main`. Keep local session data, document exports, and build output out of version control.

Clean up finished worktrees promptly so Rust build output (`src-tauri/target`) never fills the disk. Once a subagent's branch has been merged into the integration branch or `main` (or abandoned), unlock if needed, remove the worktree (`git worktree remove --force <path>`), delete its local branch once merged, and run `git worktree prune`. Never leave stale task worktrees accumulating build caches on disk.

When agents work in parallel, fetch the latest `origin/main` before merging and review overlapping changes. After the merge, check for unmerged paths, run the relevant tests on the integrated commit, and check `git status`. Preserve and identify any unrelated work in the checkout. Record the verified SHA in the GitHub issue.

Include the expected workflow and relevant checks from the testing section below in each subagent assignment. Ask for the commit, exact commands and outcomes, the workflow exercised, and any coverage gaps. For a UI change, ask for a screenshot or a description of what they inspected on screen. Confirm the evidence covers the diff before integrating it.

# Complete the user workflow

Design and verify the full workflow around each feature. Start at the user's normal entry point and follow the task through the outcome they came for. After a key action, show the result in context, confirm what happened, and make any remaining work easy to find. Include recovery when an action fails or only partially completes. Discuss the intended workflow with the user when an important decision about how it should work is unclear.

# Verify before finishing

Before reporting work complete, test every added or changed feature through the same entry point the user will use. Interact with the running app and visually inspect the result on screen or in a screenshot. Check that the result is visible and usable in the layout where the user encounters it. Run the relevant regression tests, fix failures, and repeat the check. In the handoff, state what you verified and disclose anything you could not exercise.

## Test from your worktree

Run commands from the app checkout root. Install frontend dependencies in that checkout with `npm ci` when needed. The browser suites use installed Google Chrome and deterministic fixtures. They can run without a model account.

On a fresh checkout, run `npm run build` after `npm ci` before invoking Cargo directly. The build produces the Tauri frontend assets and the embedded headless diagram renderer.

| Command | What it exercises |
| --- | --- |
| `npm run test:ui` | The built UI in Chrome with the Rust store and a simulated harness transport |
| `npm run test:web` | Chrome through the real local WebSocket and Rust bridge with a deterministic harness |
| `cargo test --manifest-path src-tauri/Cargo.toml` | Rust store, review, and provider adapter tests |
| `npm test` | All three suites, in order |

For a focused UI regression, build the frontend and test host, then filter by test name.

```sh
npm run build
cargo build --manifest-path src-tauri/Cargo.toml --example test_host
node --test --test-name-pattern='saved sessions' tests/workspace.test.mjs
```

For a visual check, start a dev server from your worktree on a free port with disposable data. This example uses port 5188.

```sh
review_data=$(mktemp -d "${TMPDIR:-/tmp}/repo-workspace-review.XXXXXX")
REPO_WORKSPACE_WEB_DATA="$review_data" npm run web -- --port 5188
```

Open the URL Vite prints, select a test folder, and exercise the workflow with a test session. Use fixture transcripts when checking session discovery. Reload the page after Rust changes. Keep the user's live sessions out of verification. Record which checks used a fixture and which used an installed harness.

# Match the app's design

Make every new visual element and user-facing feature feel polished and consistent with the surrounding interface. Reuse the app's typography, colors, spacing, icons, and interaction patterns. Visually review the result in context before calling it done.

Treat document references as first-class objects. Keep their identities stable across editors and turns, keep inline references visually distinct and easy to write around, and preserve enough context for the agent to resolve their targets. See the design principle in README.md.

Keep contextual actions close to what the user selected. Preserve their reading position and draft, and make the result of each action immediately visible. Test the full sequence from selection to editing and back to chat using realistic, scrollable content at the viewport sizes the app supports.

# Apply feedback across related workflows

When fixing a bug or acting on user feedback, identify the underlying principle. Check sibling actions, shared components, keyboard shortcuts, and fallback paths for the same problem. Fix the affected paths together and verify each one before reporting completion.
