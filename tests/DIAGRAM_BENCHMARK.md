# Diagram benchmark

The invoice case in `fixtures/invoice-diagram.mjs` pairs a short design brief with a fixed workflow graph and seven checks. The ordinary Chrome suite checks the fixed graph, including a failure case that bypasses validation, label and box spacing, a click on the return arrow at desktop width, and scrolling and keyboard selection at narrow width.

Run just the fixed case from the checkout root.

```sh
npm run build
cargo build --manifest-path src-tauri/Cargo.toml --example test_host
node --test --test-name-pattern='invoice diagram benchmark' tests/workspace.test.mjs
```

The opt-in test gives the brief to the installed Codex harness through the web app in a temporary workspace. It runs three independent chats by default and prints the result of every fact check for each generated graph. You need Chrome and an authenticated Codex CLI. These runs use the configured Codex model and can consume account usage.

```sh
npm run build
RUN_LIVE_DIAGRAM_BENCHMARK=1 node --test tests/diagram-agent-benchmark.test.mjs
```

Set `DIAGRAM_BENCHMARK_RUNS=1` for a smoke run. Keep the brief and model settings fixed when comparing changes. The score measures agreed workflow facts and allows the agent to choose IDs and layout. For a readability review, ask a reader to trace the path from upload to publication, then find where a corrected invoice goes. Record accuracy and time separately from the automated score.
