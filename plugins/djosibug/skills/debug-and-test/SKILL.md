---
name: debug-and-test
description: Use when diagnosing an application bug, fixing a regression, or verifying a browser flow in an authorized development environment.
---
# Debug and test

1. Capture the expected behavior, observed behavior, and the smallest ordinary input that demonstrates the failure. Check logs, existing tests, and relevant recent changes. Rank plausible causes and isolate them with one check at a time.
2. Add a focused regression test where the existing checks would miss the bug. Verify that it fails for the expected reason, make the smallest fix, then rerun the test and nearby checks.
3. For browser behavior, use Playwright MCP if available. Start from an authorized development or staging URL with test data. Inspect the accessibility snapshot, exercise the normal user flow, and verify the visible result. Capture a screenshot if it helps explain a visual problem. If the MCP server is unavailable, use the repository's existing browser test runner when available.
4. Report the cause, what changed, and which checks ran. Distinguish observed failures from hypotheses and report any verification gaps.

Sources include [Superpowers](https://github.com/obra/superpowers), [Matt Pocock’s skills](https://github.com/mattpocock/skills), [Playwright MCP](https://github.com/microsoft/playwright-mcp), and the [Awesome Codex Skills web app testing reference](https://github.com/composio-community/awesome-codex-skills/tree/master/webapp-testing).
