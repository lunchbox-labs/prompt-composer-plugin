# Migration

## Upgrading the OpenCode package to 1.0

Version 1.0 of the OpenCode package requires OpenCode 2; 0.3.x is the last release for OpenCode 1. The Kilo package behaves as before.

What changes for an existing setup:

- **Registration**: add the package to `plugins` in `opencode.jsonc` and remove its `tui.jsonc` entry. One entry loads the server part and the prompt viewer.
- **Commands**: a command's includes expand in the prompt it submits. Includes in typed prompts, command arguments and a command's shell output expand too; escape a marker with a backslash to send it as written.
- **Skills**: includes expand in the loaded skill, so `@skill-id` mentions receive composed text as the `skill` tool does. Skills whose body OpenCode fetches on use are not composed.
- **Edited snippets**: prompt files are read again at each submitted prompt, without a server restart.
- **Viewer**: `/view-prompts` lists agents and skills, with **Show hidden agents** in place of **Show built-in agents**. It does not list commands.
- **Discovery**: the `.opencode` directory nearest the opened directory wins over outer ones, the search continues above the Git worktree, `OPENCODE_CONFIG_DIR` takes the global directory's place, and the managed configuration directory is read last. See [Discovery](Discovery#opencode).

Agent, command and skill files need no change for Prompt Composer.

## From older Prompt Composer settings

Current Prompt Composer uses explicit includes in native bodies. It no longer reads `prompt-composer.jsonc`, accepts plugin options, or provides the `/compose-prompts` editor.

Move each default or per-agent prepend/append into the appropriate native agent body at the intended position. Shared guidance can live in a snippet referenced by several agents. Preserve the intended order and resolve any formerly conditional guidance explicitly; there is no prompt-profile selection mechanism.

Replace source-alias references such as `{{include:@team/review.md}}` with `{{include:review.md}}` after moving the file into a discovered `prompts/` directory. Remove obsolete settings after transferring the guidance. Keep native agent, command and skill definitions in the host's own files. [Discovery](Discovery) explains override order.

Use `/view-prompts` to inspect what is loaded, and edit files in your normal editor; [Usage](Usage#snippet-lifetime) says when each host reads them again. The viewer does not save or apply settings.

Agents without a nonblank authored prompt retain the host's default prompt. To compose guidance into such an agent, author its native prompt intentionally and place includes there.
