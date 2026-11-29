# Repo Workspace

A local desktop workspace for discussing a repository with Codex or Claude Code and editing an artifact beside the conversation. The Tauri app draws the conversation, formatted responses, tool activity, and approval controls. Codex runs through its app-server protocol and Claude Code runs through its JSON message interface. Both use the installed harness and its account.

## Browser development on macOS

With Rust, Node.js 22.12 or newer, and your coding CLI installed, run these commands from this directory.

```sh
npm ci
npm run web
```

Open [Repo Workspace in your browser](http://127.0.0.1:5173/). Use **Select folder** in the composer, then **Browse folders…** to navigate and **Open folder** to select the displayed directory. You can also enter a local repository path directly. A dot (`.`) selects this project. The browser runs the same Rust commands, SQLite artifact store, and installed agent harnesses as the desktop app. Keep the dev server running while you work.

Vite picks up frontend changes. After editing Rust, refresh the browser. Each new page connection runs Cargo’s incremental build before serving workspace commands. Compile errors appear in the dev server terminal. Refreshing during an active turn stops that turn. The page restores its partial reply and you can continue in the same conversation.

Browser test sessions use their own data directory at `~/Library/Application Support/org.repo-workspace.web`. Set `REPO_WORKSPACE_WEB_DATA` to choose another directory. The session list and drafts live in browser storage for this URL. Run `npm run test:web` for the browser reload regression with headless Chrome.

## Run on macOS

Install the Xcode command line tools, Rust, Node.js 22.12 or newer, and a coding CLI. From this directory run:

```sh
npm ci
npm run desktop
```

Use **+** in the session sidebar to start a chat. Type your message, choose its folder and coding agent in the composer footer, then press Enter or the send arrow. Shift+Enter adds a line break. Switch between running sessions in the sidebar. After the harness reports its available skills or commands, type `/` in the composer to pick one. The picker lists commands exposed by the structured interface. The harness must be installed and available on PATH or in a standard installation directory. Each harness uses its own login and account requirements. For a local macOS application bundle run `npm run package`. Distribution signing and notarization are future work.

To pick up a saved local conversation, select its original folder and coding agent, then choose **Open existing session** in the composer. The picker lets you read the transcript before choosing **Continue session**. Send a message from the opened chat to resume the original conversation. Close the provider session in the other app first if it is still in use.

## Try the delivery diagram

1. Ask your agent to create an event delivery diagram using the artifact tools. Open **Document** in the chat header and pick the **Email events** arrow. Choose **Add to chat**. A reference to that edge and the accepted version appears in the composer. Add “Rename this arrow to Queued email using the artifact tools” and submit.
2. Drag **Webhook worker**. Its new position appears as a pending human suggestion. Select the agent's label suggestion to preview both edits on the diagram.
3. Click **Apply selected**. Both changes enter one saved version. Reopen the same session to retrieve the document and pending suggestions. Click the paragraph to draft a text change. Unsubmitted wording restores in its field when you return.

New sessions start as chat only. An artifact proposal makes **Document** available in that chat. Dismissing the only proposal before applying any edits returns the workspace to chat only. Earlier edited documents stay available in their original sessions. SQLite holds accepted versions and proposals under the app's local data directory. Both harnesses get a session-specific artifact MCP server. A design document uses a title and Markdown body, and its first proposal opens the side panel. The delivery diagram also supports node labels, edge labels, and node positions. A conflicting Apply preserves the original drafts. Each chat has its own working folder and harness conversation ID. Follow-up turns resume the same conversation. SQLite stores the native messages. Older terminal sessions open as read-only text and the next message starts a fresh harness conversation. Quitting stops active processes.

Select document text or click an image, diagram node, or edge to open its review toolbar. **Add to chat** inserts a reference at the cursor. **Comment** lets you write a note beside the selection and insert references to other comments, suggestions, or passages. **Suggest edit** opens an editor. Press Backspace on a plain-text selection to draft a deletion. Saving a comment or suggestion queues it for the next message. To edit unsent feedback, click its highlight, numbered marker, or entry in the composer. Type `@` in the composer to find an unsent or shared comment and insert its reference at the cursor. The composer shows what will go with your message, and **Send message** also works when you have feedback and no message text. Use **Apply selected** to commit the suggestions you choose.

## Design principle

References are first-class objects. A reference has a stable identity and points to a specific passage, visual element, comment, or suggestion. Its visible number belongs to the current draft or sent message. Draft numbers close up when a reference is removed. Keep the chat and comment editors pleasant to write in. People should be able to type naturally around several references, reuse them across messages, and follow matching highlights on the document. Send the visible numbers and enough context for the agent to resolve each one, including references inside comments.

The approved design also calls for structural diagram operations, richer document history and Google Docs export. Those are later milestones.

## Verify

```sh
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

For the browser regression suite, install Google Chrome and run `npm run test:ui`. It opens the built frontend in headless Chrome and exercises the production Rust store in temporary databases. The tests cover draft recovery, saves that finish during another edit, selecting and dragging diagram elements, and resolving conflicting proposals.

## Session diagnostics

Run `python3 scripts/session-log.py` to list local session IDs and folders. Use `python3 scripts/session-log.py --session UUID` for the timestamped timeline. Add `--chat` to include saved message and activity text. The desktop app writes JSON Lines files under `~/Library/Application Support/org.repo-workspace.desktop/session-events/`. Entries include UI panel transitions and their cause, turn IDs, harness message types, tool calls, artifact mutations, and document snapshots. Streaming events record byte counts. Typed drafts, secret answers, and raw protocol payloads are excluded. Events start with this build. Earlier sessions can have saved chat and document data without an event trace.

Product follow-ups are tracked in [BACKLOG.md](BACKLOG.md).
