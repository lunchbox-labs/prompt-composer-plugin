# On-demand verification

This project contains a native `verification` skill and a reusable checklist in `.opencode/prompts/verification.md`.

Add the plugin to `plugins` in `opencode.jsonc`, open this folder as the project and ask the agent to load `verification`, or mention `@verification` in a prompt. Prompt Composer expands the include in the loaded skill, so both receive the checklist, and `/view-prompts` shows the composed body under **Skills**.

The checklist is read again at each submitted prompt, so an edit applies to the next one. OpenCode owns skill discovery and permissions. This is a project example; the package does not install global help skills.
