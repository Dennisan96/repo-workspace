# Cited design and next-day review pilot

[Issue #143](https://github.com/Dennisan96/repo-workspace/issues/143) asks whether five independent author–reviewer pairs can complete a review without coaching. A fixture rehearsal contributes **zero pairs**. This study cannot clear the separate release gates in #1, #7 or #8.

## Facilitator setup

1. Schedule both days with five consenting pairs. Use one engineer as author and one teammate as reviewer per pair. Explain observation, data retention and the right to stop. Use approved, isolated test accounts for the agent and Google Docs, synthetic content only and sharing restricted to the assigned reviewer. Check access separately before the task. Record missing roles, access failures and blocked handoffs.
2. Copy the [scorecard](scorecard.md) outside Git. Record the app SHA (`git rev-parse HEAD`), platform and browser versions for both roles, provider, CLI and model. Keep the build and prompts fixed. Use fresh test profiles and a separate data directory for each pair. The app retains whole cited files and chat history.
3. From the checkout root follow the [browser prerequisites](../../README.md#browser-development-on-macos). Run the first three commands once. Then create a fresh fixture for each pair. Choose a private study directory outside the checkout that will persist overnight.

```sh
npm ci
npm run build
node --test tests/pilot/prepare.test.mjs

study_dir=$(mktemp -d "$HOME/workspace-study.XXXXXX") &&
pilot=$(TMPDIR="$study_dir" node tests/pilot/prepare.mjs) &&
printf 'Workspace folder: %s/delivery\n' "$pilot" &&
REPO_WORKSPACE_WEB_DATA="$pilot/data" npm run web -- --port 5188
```

Use one server at a time. Save the local path privately to resume the **same** server command and data directory on day two. Supply the author the printed workspace path, app URL, title and assigned test contact. Start at a new chat. Give the reviewer only the author's handoff on day one. Keep the answer key and observation sheet out of both workspaces.

For a dry run use a separate fixture. Choose the delivery folder, open **Repository documents** and select **Delivery acknowledgments**. Check the decision and dashed return arrow. Suggest a new arrow label, review the change, commit a version and reload. This check needs no chat send or external share. Discard this fixture before the study.

## Read one prompt at a time

**Author, day one.** “Prepare a proposal called *Delivery acknowledgments* from the existing design in this folder. Get an agent draft that cites the implementation. Show how you verified what a successful response guarantees. Revise the return arrow to make that guarantee clear and review the change. Commit a document version and give your reviewer that specific version for feedback in Google Docs.”

**Reviewer.** “Show which revision you received. Leave a question on the passage describing the guarantee that would help you decide whether to approve it.”

**Author, after feedback.** “Bring the question back into the workspace on the passage it concerns, address it in the design and commit a second version. Make it available for comparison while preserving the original review.”

**Both, following calendar day.** Start with fresh tabs at the app and Docs home screens, keeping the study accounts and data. Give only the title. “Find *Delivery acknowledgments* by title. Show the original question on the earlier revision and explain what changed in the later one.” Observe the author finding the workspace design and the reviewer recovering the original review. Have each explain the change.

## Observe and score

Read prompts verbatim. The agent and normal handoff are part of the task. Before helping, record the role, stage, elapsed time, obstacle and attempted recovery. Repeating a prompt is neutral. Count any procedural hint, answer, demonstration or intervention by another person as assistance, including help from the partner. After a request or a stall, offer a hint and log what it changed. If still stuck, record the blocker before optionally setting up the next stage. A skipped step stays incomplete.

- Start timing when the author receives the first prompt. Record whether the first submission produced an agent response without retry and how any failure resolved. Stop the draft timer only when a draft has a citation and the author checks the cited lines against the source. Include retries and waits. Record elapsed time at stop if incomplete.
- **Answer key.** `submit.mjs` lines 2–3 await queue acceptance before returning 202 and a job ID. Delivery is later. Check the author selects the API → Client arrow (`response`, originally “Done”), reviews the proposed change and commits a label conveying acceptance. An agent fixing it before selection leaves selection unobserved.
- Call the first **committed review version** A and the later addressed version B. Record the actual version and revision identifiers locally. Opening the seed may already create version 1. Compare intended A with the copy sent, the revision identified and the copy actually commented on. A wrong copy caught before posting is a near miss. Feedback posted on another revision is a wrong-version event even if corrected. Count both event types separately and record recovery.
- Keep separate Google Docs copies of A and B. Check that the question is anchored to the intended passage in A, then to the same passage and revision in the workspace. A queued draft alone is insufficient. Check the saved thread, the answer in committed B, preservation of A and next-day retrieval. Record the first and final placement, including whole-document fallbacks.

Score the whole pair **U** if all task outcomes are observed without help, **A** if completed with help, **B** if attempted but incomplete, or **D** if either participant drops out, including a missed return. Self-recovery can still earn U. A wrong-version post must be corrected on A to finish. Missing recruits or access preventing a start remain **missing** with a reason. Keep five slots in the denominator and mark pending follow-ups explicitly. Report U/5 against the proposed **4/5** learning target even on a miss. Label any incomplete study and avoid treating absent observations as product failures.

Keep raw notes private. Exclude identities, account details, links to shared copies, credentials, transcripts and repository contents from the summary. After follow-up, revoke sharing and dispose of test copies, profiles, repositories and workspace data under the agreed retention plan. Publish only the anonymized report from the scorecard on #143.
