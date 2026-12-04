---
name: review-change
description: Use when reviewing a local diff or GitHub pull request for correctness, regressions, and missing verification.
---
# Review a change

Resolve the base and head before reviewing. Start with the diff and trace changed paths to their callers and tests. For a GitHub pull request, use GitHub MCP to read the PR description, files, and available checks. Keep review output in the conversation unless the user explicitly requests posting.

If OpenQodex is installed and this repository already opts in through .openqodex/config.yaml, inspect its configured reviewer and consult openqodex review --help for the installed version. Use its local review for an independent pass when authorized. Otherwise, complete the review directly. Verify each external finding against the current diff and surrounding code.

Return actionable findings ordered by impact, with file and line references, the user-visible consequence, and a concise fix direction. If there are no findings, state that and report any material test gaps.

See [OpenQodex](https://github.com/openqodex/openqodex) and [GitHub MCP Server](https://github.com/github/github-mcp-server).
