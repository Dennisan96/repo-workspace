# Repo Workspace

Repo Workspace helps senior engineers develop technical designs quickly with a coding agent. You and the agent work on the same design document beside the conversation. You can read the rendered proposal, point to a sentence or a diagram arrow, and decide which revisions to keep.

## Why technical design needs a shared workspace

An agent can produce a first draft quickly. Much of the engineering work happens on the next read. A diagram might imply that an API waits for a worker to finish, while the text says the API returns as soon as it queues the job. Spotting that discrepancy takes engineering judgment. Acting on it should be as simple as pointing to the arrow and explaining when the API actually returns.

**Markdown makes a design easy to read once rendered.** In a typical file-and-chat workflow, the preview is where you notice a problem, and the source editor is where you can select text for the agent. Even an editor with “add to chat” can leave you searching the raw Markdown for the sentence you just read. If the problem is an arrow in a rendered diagram, you also have to work out which line of diagram source drew it.

**HTML gives the agent room to explain a design visually.** A generated page can lay out services, queues, and request paths so their relationships are easy to see. As a reviewer, you might want to rename one box yourself or ask the agent to reroute one connection. The page alone gives you no shared editing cursor. You end up inspecting markup or describing the target in chat as “the second arrow on the right,” a description that can go stale on the next revision.

## How an engineer and an agent revise a design

Suppose you ask Codex or Claude Code to draft the design for moving request processing to a background worker. As you read the draft, you can work through the discrepancy directly in the document.

1. Select the sentence about the API response and type the wording you want to propose. You can make a small correction where you spotted it.
2. Click the arrow in the inline diagram, choose **Comment**, and write “Show the API returning after the queue accepts the job.” When you send the comment, the agent receives a reference to that arrow and the document revision you reviewed.
3. Ask the agent to bring the diagram into agreement with the text. Review its proposed edits alongside your own in **Changes**, then commit the suggestions you accept as the next document version.

The engineer can spend the review deciding whether queue acceptance is the right guarantee. The workspace carries the context of *which sentence* and *which arrow* through the conversation, so each round of feedback can build on the last.

## Browser development on macOS

With Rust, Node.js 22.12 or newer, and your coding CLI installed, run these commands from this directory.

```sh
npm ci
npm run web
```

Open [Repo Workspace in your browser](http://127.0.0.1:5173/). Use **Select workspace** in the composer to choose a recent folder or **Open folder…** to browse. The browser starts in your home folder for a new chat. Use **Working folder** to open the folder where the server is running, or enter a path and press Enter to go there. Select **Choose folder** to use the displayed folder for the chat. The browser runs the same Rust commands, SQLite artifact store, and installed agent harnesses as the desktop app. Keep the dev server running while you work.

Vite picks up frontend changes. The first workspace connection starts a local Rust host shared by the tabs on that web server. Refreshing or closing a tab leaves its turn running. Reopen the chat to see its progress or answer an outstanding approval. Restart the development server after editing Rust. Server shutdown stops its active harness processes. On reopening, check the saved turn status before sending again. Compile errors appear in the dev server terminal.

The web app saves chats and documents in `~/Library/Application Support/org.repo-workspace.web`. Set `REPO_WORKSPACE_WEB_DATA` to choose another directory. Opening the same web instance in another browser recovers saved chats from that directory. Unsent drafts and attachments are saved in the workspace database. Each browser tab remembers its selected chat. Run `npm run test:web` for the browser reload and recovery regression with headless Chrome.

For a direct `cargo test --manifest-path src-tauri/Cargo.toml` on a fresh checkout, first run `npm ci` and `npm run build` to generate the frontend assets and bundled renderer. `npm test` builds the assets before running the suites.

## Run on macOS

Install the Xcode command line tools, Rust, Node.js 22.12 or newer, and a coding CLI. From this directory run:

```sh
npm ci
npm run desktop
```

Use **+** in the session sidebar to start a chat. Type your message, choose its folder and coding agent in the composer footer, then press Enter or the send arrow. Shift+Enter adds a line break. Switch between running sessions in the sidebar. After choosing a folder, type `/` or `/skills` to find enabled Codex skills before your first message. Type `$` at the cursor to add a skill within a draft. Type a few letters to filter, then click a skill or use the arrow keys and Enter. You can also type a known `/skill-name` at the beginning of a message. For Claude Code, type `/` to find project commands. The harness must be installed and available on PATH or in a standard installation directory. Each harness uses its own login and account requirements.

Use **Search sessions** and the workspace filter to find chats in the sidebar. Open a chat’s actions to rename, archive, or delete it. **Archived** shows archived chats and lets you restore them. Deleting removes the local chat, drafts, and images. Repository files, shared documents, and the provider’s original conversation remain available.

Paste a screenshot into the message field or choose **Attach image**. Codex and Claude Code receive PNG, JPEG, or WebP images with your message. A message can contain up to four images of 3 MB each, with an 8 MB combined limit.

While the agent works, use **Queue message** to save one follow-up with its attachments. It sends after the current turn completes. **Move to draft** returns the queued message to an empty composer. If the previous turn stops or fails, the follow-up stays saved so you can review it before sending.

Run `npm run package` to build a local macOS application bundle. Without Apple signing settings, Tauri seals the bundle with an ad-hoc signature. For distribution outside the Mac App Store, configure a Developer ID Application identity and notarization credentials before packaging. [Tauri macOS code signing](https://v2.tauri.app/distribute/sign/macos/)

To pick up a saved local conversation, select its original folder and coding agent, then choose **Open existing session** in the composer. The picker lets you read the transcript before choosing **Continue session**. Send a message from the opened chat to resume the original conversation. Close the provider session in the other app first if it is still in use.

To take a saved chat to Codex or Claude Code, choose **Continue in terminal** in the composer. Save the committed document to Markdown from this dialog when needed, then give the agent the displayed repository path. Prepare and copy the command into a local terminal to open the saved conversation in its original folder. Exit the terminal session and choose **Return to chat** to bring new messages into the same chat. Repo Workspace pauses chat sends during the handoff and keeps your draft and attachments. Close independently opened copies of the provider conversation before switching clients. If the provider transcript is missing or has changed, **End handoff** releases the handoff and keeps the saved conversation ID.

## Return to the previous app version

The previous version reports `no such table: migrated_sources` if it opens a workspace after the transcript storage upgrade. Quit Repo Workspace and stop any web server using the same data folder. Before replacing the app, run the following command with the **new** app still installed.

```sh
"/Applications/Repo Workspace.app/Contents/MacOS/repo-workspace" --downgrade-sessions \
  "$HOME/Library/Application Support/org.repo-workspace.desktop"
```

For a web workspace, pass the web data folder instead. The default is `~/Library/Application Support/org.repo-workspace.web`. From the newer source checkout, use `cargo run --manifest-path src-tauri/Cargo.toml -- --downgrade-sessions <data-folder>` after building the frontend.

The command restores the latest saved chats for the previous version, including attachment references, in the existing database. Once it reports success, open the previous app. Opening the newer app again upgrades the database again.

## How coding harnesses connect

The macOS app and browser display the same conversation, tool activity, and approval controls through a shared Rust implementation. Codex runs through its app-server protocol and Claude Code runs through its JSON message interface. Both use the installed harness and its account.

The [Rust session service](src-tauri/src/session_runtime.rs) owns the running process, the native conversation ID, and delivery of approval answers. Both clients send the same workspace commands and read a versioned snapshot. The service records a submission before sending it. The composer keeps the draft and references until the harness accepts the turn. Refreshing a browser tab reattaches to the same running process. Restarting the host restores the saved state and retires outstanding approval buttons.

To add a coding harness, implement its [adapter](src-tauri/src/provider/mod.rs) and add its entry to the [provider registry](src-tauri/src/provider/registry.rs). The adapter translates launch, resume, messages, input requests, and interruptions. Its registration declares available discovery and settings. The desktop and web pickers read that registry. Exercise acceptance, rejection, uncertain delivery, and resume in the [adapter replay tests](src-tauri/src/provider/tests/replay.rs), then verify a cited proposal through the running app.

Repository saves write authored diagrams as Mermaid with the editable source embedded in the Markdown file. A Mermaid-capable viewer can render the figure. Reopening a generated figure restores its stable IDs, node positions, groups, and labels.

Use **Outline** to jump between document headings and **Find** or **⌘F** to search the rendered text. Press Enter for the next match or Shift+Enter for the previous one. **Edit Markdown** opens the full title and source and stages your changes for review.

Open **Version history** to view or compare committed revisions. When reviewing changes, you can add a revision note before committing. **Restore as suggestion** stages a historical version for review as a new revision, keeping the later versions available.

## Review diagrams in a document

1. Ask your agent to create an inline diagram, for example “Create a delivery design doc with a diagram showing the email and webhook paths.” Open **Document**, then click a box or arrow. You can also focus it and press Enter or Space.
2. Choose **Add to chat** to insert a reference at the cursor or **Comment** to queue feedback. Double-click a box or arrow label, press **F2** on a focused diagram part, or choose **Suggest edit** to rename it. Use **Changes** to review and commit the labels you accept.
3. A reference includes the diagram ID, element kind, element ID, and document version. The reference still finds the element after a label or position change if its IDs stay the same. For full diagram edits, ask the agent to keep the IDs on surviving elements.

Drag a node to preview its new position. Choose **Undo move** to discard the preview or **Apply update** to save it. Choose **Review move** when there are other suggestions to review together. From the node toolbar, choose **Move node** to adjust the position with the arrow keys. Press Enter to preview or Escape to cancel.

To comment on several components together, start a mouse drag on the diagram background. The selection box highlights the nodes and arrows it touches. Release and choose **Comment** to queue one note for the group. The agent receives the selected IDs and labels, arrow endpoints, and the document revision. Click a highlighted component, the numbered marker, or the composer entry to reopen an unsent group comment.

Choose **Edit diagram** to add or remove nodes and edges, or reconnect an existing edge. **Review change** opens the diagram in Changes. Removing a node also removes its connected edges. Reconnecting an edge keeps the ID used by existing references.

Authored flow diagrams can place nodes in labeled `groups`, such as service boundaries or trust zones. A node can have a `kind` of `service`, `database`, `queue`, `external`, `decision`, or `terminal`, and an edge can have a `style` of `solid`, `dashed`, or `bidirectional`. An ungrouped node and an unspecified kind or style remain valid.

In addition to editable `flow` diagrams, agents can author six reviewable technical design chart types inside `workspace-diagram` fences: `sequence` (participants, sync/async/reply messages, `alt`/`opt`/`loop`/`par` blocks, notes), `state` (initial/normal/terminal/error states, guarded transitions, composite groups), `er` (entities, PK/FK/UK fields, crow's-foot relations), `class` (stereotypes, fields/methods, UML relations), `gantt` (rollout sections, tasks, milestones, dependencies), and `chart` (bar and line charts with SLA/target thresholds). Reviewers can click any element to add a chat reference, leave single or marquee group comments, preview proposals, export crisp PNGs to Google Docs, and save lossless Mermaid equivalents to Git (`sequenceDiagram`, `stateDiagram-v2`, `erDiagram`, `classDiagram`, `gantt`, and `xychart-beta`). Agents revise these chart types through `preview_diagram` and `suggest_diagram` while preserving stable element IDs.

Embedded PNGs can be referenced as whole images. Ask the agent to regenerate an existing image as an inline diagram to review its boxes and arrows individually.

Both harnesses discover document tools on the session's `workspace_artifacts` server. `create_document` opens a draft, `read_artifact` reads the current document, and `suggest_changes` stages prose edits. `preview_diagram` checks a candidate, and `suggest_diagram` stages either a full graph or a single node or arrow label edit.

During a workspace turn, Codex and Claude Code can call `preview_diagram` with an unsaved candidate, even after the last workspace tab closes. The tool returns a PNG and observations about label truncation, clipping, horizontal overflow, and possible arrow crossings through boxes. It uses the last measured width for the document and chat, the anticipated width for a chat without an open document, or 420 CSS pixels when there is no measurement. Agents can pass `scroll_x` or `scroll_y` to inspect another part of a large diagram and use the regular artifact tools to stage the result for review.

Diagram previews use the renderer bundled with Repo Workspace and an installed Chrome, Chromium, or Edge executable. The host checks macOS Applications directories and PATH. Set `REPO_WORKSPACE_PREVIEW_BROWSER` to an absolute executable path to select a different installation. The preview runs in an isolated headless browser profile.

Use `layout.main_path` with an ordered list of connected arrow IDs to align a diagram's primary flow. Use `layout.return_edges` with arrow IDs to route loops away from that flow. Both hints are optional. An authored node can also have a `position` pair `[x, y]` for its center in diagram coordinates. Nodes without a position stay in the automatic layout. Keep complex stages in separate diagrams when readers need an overview and a detailed view.

New sessions start in chat. In the default Manuscript theme, the first proposal opens in Folio with the composer below the document. Use **Show chat** to read the conversation, **Composer tools** to change settings or attach an image, and **Document actions** to find text, edit Markdown, save or export. After closing the proposal, choose **Document** to reopen it.

Dismissing the only proposal before applying any edits returns the workspace to chat only. Earlier edited documents stay available in their original sessions. SQLite holds accepted versions and proposals under the app's local data directory. Both harnesses get a session-specific artifact MCP server. A design document uses a title and Markdown body. The delivery diagram also supports node labels, edge labels, and node positions. A conflicting Apply preserves the original drafts. Each chat has its own working folder and harness conversation ID. Follow-up turns resume the same conversation. SQLite stores the conversation the app displays, the last confirmed turn state, and any outstanding input requests. Older terminal sessions open as read-only text and the next message starts a fresh harness conversation. Quitting stops active processes.

Select document text or click an image, diagram node, or edge to open its review toolbar. **Add to chat** inserts a reference at the cursor. **Comment** opens the session composer with your selection attached, where you can write a note and insert references to other comments, suggestions, or passages. Select a rendered passage and type to draft its replacement, or press Backspace to draft a deletion. **Suggest edit** also opens the editor and gives you Markdown source for selections that need a source edit. Use the editor’s undo shortcut to undo typing, or press Escape to cancel a direct edit. Saving a comment or suggestion queues it for the next message. To edit unsent feedback, click its highlight, numbered marker, or entry in the composer. Type `@` in the composer to find an unsent or shared comment and insert its reference at the cursor. The composer shows what will go with your message, and **Send message** also works when you have feedback and no message text. Open **Changes** and select **Commit version** to create a revision from the suggestions you accept. When you select several previews, **Review selected** opens those edits in **Changes**. Overlapping suggestions stay available for you to choose between.

After sharing a comment, open its marker or find it in **Comments**. Choose **Reply** to write in the same composer. Choose **Save** to queue the follow-up and return to your chat draft. You can edit or remove it in chat. When you send your message, the agent receives the follow-up and it appears in the original thread, visible from any chat on that document. If a later revision removes the selected passage or its location becomes ambiguous, the thread stays under **Open** with its original quote. You can still reply, resolve it, or reopen it from **Resolved**.

## Cite repository code

Select the session folder and ask in chat, for example, “Draft a delivery design in Document. Cite only lines 3–6 of `src/delivery.js` for the current handler. Leave repository files unchanged.” Use a path relative to that folder. You can also name a symbol or ask for the whole file.

**A range citation retains the entire source file locally.** `capture_code_evidence` reads the working file and compares its bytes with Git `HEAD`. Repo Workspace saves the full text, revision, selected range and any symbol or summary in `workspace.sqlite` in the app’s data directory, associated with the selected folder. Capture leaves repository files unchanged. Only request capture for files you’re comfortable retaining in full.

The tool returns an evidence ID, a page of the selected lines, revision and provenance, Markdown citations and a permalink when available. The agent can request additional pages within the range with `inspect_code_evidence`. A match with `HEAD` pins the citation to that commit. **Working copy** identifies a snapshot whose bytes could not be verified against that commit, including uncommitted edits.

A proposed change can cite existing source as context. Select a source number to see the captured lines, then choose **Check source** to compare them with the working tree. Choose **Open code evidence** for the full passage and its provenance. The saved capture stays available if the original file, Git revision, or session folder becomes unavailable.

If capture fails, the turn shows the affected source and any reported reason. A diagram preview alone leaves no editable document. **Stop here** leaves your work in place. **Revise request** and **Continue without citation** prepare a message for you to review before sending. Without that citation, omit or flag any unsupported claims as unverified.

Choose the source count beside the version to compare that committed version’s citations with the working tree. Older documents with portable citation links may show **Check sources**. Expand the results for individual statuses and excerpts. Exact matches at new locations are marked **Moved**. Review the surrounding code to validate a claim, and choose **Check again** after editing the source.

Open **Repository documents → Citation upkeep** to choose **Automatic** or **Manual** for the workspace. Automatic is the default. It refreshes evidence that still supports the document’s wording and stages proposed wording changes in **Changes**. Manual pauses automatic upkeep. Single-source and whole-document checks are available in both modes.

Expand **Source activity** in a citation preview or in **Code evidence** to see why a captured source was updated or retained. **Version history** records automatic source updates. Open an earlier version to inspect its captured evidence, then choose **Restore as suggestion** and commit the restore through **Changes** if you want to revert the update.

## Open and save repository Markdown

Select the workspace folder, then choose **Repository documents** in the header. Find a `.md` or `.markdown` file by title or path. In a Git workspace, discovery includes tracked files and unignored untracked files. The picker’s **Preferred folders** setting brings those folders to the top and suggests the first one for new documents. Use `.` to suggest the workspace root.

Opening a file records a local version in the chat. Commit the edits you want through **Changes**, then open **Save to repository**. The composer shows the current Git branch and whether the working tree is clean or dirty. Use **Review diff** to compare the committed workspace version with the working-tree file or the file at **HEAD**. Choose **Save Markdown** to write the committed version.

If the working-tree file changed outside the workspace, Save shows both Markdown sources and asks you to reconcile them. Choose **Save Markdown** after reconciliation to write the result. After saving, expand **Git handoff** to copy path-scoped commit commands or the GitHub CLI command to open the PR form. Run either in your terminal when ready. Use **Repository documents** in a new chat to reopen a saved file.

## Copy a document to Google Docs

Commit the changes you want a teammate to review. In **Document**, use **Version history** to choose an older committed version, or stay on the latest. Select **Export** in the document toolbar, then choose **Copy version** in **Copy for Google Docs**. Open a new Google Doc and paste with `⌘V`. The pasted document includes its source version and revision ID.

Use **Share** in Google Docs and give your teammate **Commenter** access to request feedback. For each later revision, paste into another new Google Doc so the earlier review and comments stay in place. If Google Docs omits an inline image, return to Repo Workspace and use **Copy a diagram image separately** to paste the PNG below its caption. The workspace uses your local clipboard and requires no Google credentials.

Open the reviewed version and choose **Comments**. Write or paste feedback into the comment box. A comment applies to the whole document unless you **Choose passage**. Pasting separate lines labeled with names such as `Priya:` and `Leo:` creates editable comments. Use **Split at cursor** or **Combine with previous** to adjust the breaks.

You can also paste an excerpt after `Quote:` and feedback after `Comment:` on a new line. Separate these comments with `---` on its own line. If an excerpt matches several passages, choose a location or the whole document. **Queue comment** adds feedback to the current chat’s unsent draft. Review the draft and choose **Send** to share it with the agent.

## Design principle

References are first-class objects. A reference has a stable identity and points to a specific passage, visual element, comment, or suggestion. Its visible number belongs to the current draft or sent message. Draft numbers close up when a reference is removed. Keep the chat and comment editors pleasant to write in. People should be able to type naturally around several references, reuse them across messages, and follow matching highlights on the document. Send the visible numbers and enough context for the agent to resolve each one, including references inside comments.

The approved design also calls for structural diagram operations, and richer document history as later milestones.

## Verify

```sh
npm test
```

Install Google Chrome for the browser suites. See [testing from a worktree](AGENTS.md#test-from-your-worktree) for focused tests and an isolated browser session for visual checks.

Run `npm run check:types` and `npm run check:format` to check the frontend source and code formatting. CI also runs Clippy over all Rust targets with warnings treated as errors.

## Session diagnostics

Click the info icon next to the active chat title to copy the local session UUID and the host's data directory. If clipboard access fails, select and copy the locator shown below the header. To read that session's timeline, run `python3 scripts/session-log.py --data-dir '/path/from/locator' --session UUID` with the copied values. Use the reported directory for a web session, including when `REPO_WORKSPACE_WEB_DATA` overrides the default.

Run `python3 scripts/session-log.py` to list local session IDs and folders. Use `python3 scripts/session-log.py --session UUID` for the timestamped timeline. Add `--chat` to include saved message and activity text. The desktop app writes JSON Lines files under `~/Library/Application Support/org.repo-workspace.desktop/session-events/`. Entries include UI panel transitions and their cause, turn IDs, harness message types, tool calls, artifact mutations, and document snapshots. Streaming events record byte counts. Typed drafts, secret answers, and raw protocol payloads are excluded. Events start with this build. Earlier sessions can have saved chat and document data without an event trace.

Product follow-ups are tracked in [BACKLOG.md](BACKLOG.md).
