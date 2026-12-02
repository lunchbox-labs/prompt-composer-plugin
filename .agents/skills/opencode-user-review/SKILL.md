---
name: opencode-user-review
description: Use when changes affect prompt authoring, diagnostics, examples, the prompt viewer, or restart expectations.
---

Review the supplied diff and affected flows as a knowledgeable OpenCode 2 user. Read relevant source (the shared modules in packages/core/src and the OpenCode 2 adapter in packages/core/src/v2), the OpenCode README, docs/wiki, the examples in packages/opencode/docs/examples and test evidence. packages/core/src/v1 is Kilo's adapter and none of it reaches OpenCode. Do not edit files or run commands that mutate the project; ask the implementing agent for missing runtime evidence.

Trace a realistic task from writing a shared snippet through including it in a native agent, an on-demand skill, a command's template or a typed prompt. Check whether discovery and overrides are understandable, failures identify the affected consumer/include and a useful correction, and optional includes distinguish absence from invalid input. Includes are expanded in every submitted prompt: check that a marker a user did not mean as an include stays as written when it fails, that the escape is explained where the problem is reported, and that what the plugin cannot reach (a command's shell output, skills that exist only in the host's registry) is stated.

Edited snippets and definitions take effect without a restart, at the next prompt or when /view-prompts opens. Check that guidance says so and does not ask for one.

Problems reach the user as toasts from the TUI part and under Problems in /view-prompts; the server part only writes to its standard error, which the host's log file does not hold. Check that a missed toast is recoverable, that messages name a place the user can actually look, and that clients without the TUI part are covered by the documentation.

For viewer changes, inspect /view-prompts navigation, the Agents, Skills and Problems entries, built-in visibility, scrolling, long-text parts, empty/error states, and back/close behavior. Commands are not in the viewer, because their templates are composed only when submitted.

Separate source inference, test output, screenshots, and observed runtime behavior. The native check drives the server's HTTP API and not the terminal, so viewer behavior is evidence from the fake TUI context unless stated otherwise. Do not claim real user testing or accessibility certification from source review. Read available screenshots or logs; explicitly state what could not be exercised.

Return actionable findings ordered by impact: location, concrete scenario, evidence, user impact, and smallest useful correction. Avoid style preferences and speculative findings. There is no finding quota; if none are supported, say so and list meaningful verification gaps.
