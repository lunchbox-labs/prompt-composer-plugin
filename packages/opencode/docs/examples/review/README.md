# Review guidance

This project contains a native `review` agent, a `/check` command and shared prompt snippets. Its `.opencode/opencode.jsonc` loads the plugin, so open this folder as the project.

The agent includes review context before its task and the findings format within its body. `/check` uses the same findings snippet after `Review $ARGUMENTS.`. These inline includes determine ordering; there is no separate agent-rule settings file. The files under `.opencode/` are the complete, runnable source.

Select `review` and use `/view-prompts` to read the agent's loaded prompt. Run `/check src/api` to submit the command: OpenCode puts the arguments in place of `$ARGUMENTS`, then the include expands in the submitted prompt, so the session shows the findings format in place of the marker. Edited snippets apply from the next prompt. To override a shared snippet, use the same relative filename in a later prompt root; see [Discovery](https://github.com/lunchbox-labs/prompt-composer-plugin/wiki/Discovery).
