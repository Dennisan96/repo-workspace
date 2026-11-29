# Coordinate parallel work in Git

Give each subagent that edits the app its own Git worktree and branch. Agree on the files or interfaces it owns before it starts. Have it commit its changes and report what it verified. Review each branch before integrating it into `main`, then verify the combined workflow in the running app. Keep local session data, document exports, and build output out of version control.

# Complete the user workflow

Design and verify the full workflow around each feature. Start at the user's normal entry point and follow the task through the outcome they came for. After a key action, show the result in context, confirm what happened, and make any remaining work easy to find. Include recovery when an action fails or only partially completes. Discuss the intended workflow with the user when an important decision about how it should work is unclear.

# Verify before finishing

Before reporting work complete, test every added or changed feature through the same entry point the user will use. Interact with the running app and visually inspect the result on screen or in a screenshot. Check that the result is visible and usable in the layout where the user encounters it. Run the relevant regression tests, fix failures, and repeat the check. In the handoff, state what you verified and disclose anything you could not exercise.

# Match the app's design

Make every new visual element and user-facing feature feel polished and consistent with the surrounding interface. Reuse the app's typography, colors, spacing, icons, and interaction patterns. Visually review the result in context before calling it done.

Treat document references as first-class objects. Keep their identities stable across editors and turns, keep inline references visually distinct and easy to write around, and preserve enough context for the agent to resolve their targets. See the design principle in README.md.

Keep contextual actions close to what the user selected. Preserve their reading position and draft, and make the result of each action immediately visible. Test the full sequence from selection to editing and back to chat using realistic, scrollable content at the viewport sizes the app supports.

# Apply feedback across related workflows

When fixing a bug or acting on user feedback, identify the underlying principle. Check sibling actions, shared components, keyboard shortcuts, and fallback paths for the same problem. Fix the affected paths together and verify each one before reporting completion.
