# Migration

## Upgrading the OpenCode package to 1.0

Version 1.0 of the OpenCode package requires OpenCode 2; 0.3.x is the last release for OpenCode 1. The Kilo package behaves as before.

What changes for an existing setup:

- **Registration**: rename `plugin` to `plugins` in `opencode.jsonc` and keep the package's entry there; that one entry loads the server part and the prompt viewer. OpenCode 2 does not read `tui.jsonc`. It copies the `plugin` entries of a global `tui.json` into `~/.config/opencode/cli.json`, so remove Prompt Composer's entry from `cli.json` if it is there.
- **Version**: an entry without a version stays on the version that is installed. Run `opencode plugin update @lunchbox-labs/opencode-prompt-composer` to get 1.0. To stay on OpenCode 1, pin both entries, in `opencode.jsonc` and in `tui.jsonc`, to `@lunchbox-labs/opencode-prompt-composer@0.3`.
- **Commands**: a command's includes expand in the prompt it submits. So do includes in typed and pasted prompts, in command arguments and shell output, and in prompts given to subagents; [Usage](Usage#what-is-expanded-in-a-submitted-prompt) has the full list. Escape a marker with a backslash to send it as written.
- **Placeholders in snippets**: OpenCode substitutes `$ARGUMENTS`, `$1` and `` !`command` `` before the includes expand, so a snippet that contains them now sends them as written, and OpenCode appends the arguments to a template without a placeholder of its own. Move placeholders and shell syntax into the command template.
- **Failing and optional includes**: an include that fails in a submitted prompt's own text stays in the prompt as written, with the warning, instead of being left out. An optional include in a command's template whose snippet is absent also stays as written, where it used to expand to nothing; put it in a snippet the template includes if it should disappear.
- **Skills**: includes expand in the loaded skill, so `@skill-id` mentions receive composed text as the `skill` tool does. Built-in skills and skills from MCP servers are not composed.
- **Problems**: every current problem is listed under **Problems** in `/view-prompts`; the OpenCode log does not hold them.
- **Edited snippets**: prompt files are read again at each submitted prompt, without a server restart.
- **Viewer**: `/view-prompts` lists agents and skills, with **Show hidden agents** in place of **Show built-in agents**. It does not list commands.
- **Discovery**: the `.opencode` directory nearest the opened directory wins over outer ones, the search continues above the Git worktree, `OPENCODE_CONFIG_DIR` takes the global directory's place, and the managed configuration directory is read last. See [Discovery](Discovery#opencode).

Apart from placeholders inside snippets, agent, command and skill files need no change for Prompt Composer.

The 0.3 guidance on using Config Composer alongside is gone: 1.0 is not tested together with Config Composer.

## From older Prompt Composer settings

Current Prompt Composer uses explicit includes in native bodies. It no longer reads `prompt-composer.jsonc`, accepts plugin options, or provides the `/compose-prompts` editor.

Move each default or per-agent prepend/append into the appropriate native agent body at the intended position. Shared guidance can live in a snippet referenced by several agents. Preserve the intended order and resolve any formerly conditional guidance explicitly; there is no prompt-profile selection mechanism.

Replace source-alias references such as `{{include:@team/review.md}}` with `{{include:review.md}}` after moving the file into a discovered `prompts/` directory. Remove obsolete settings after transferring the guidance. Keep native agent, command and skill definitions in the host's own files. [Discovery](Discovery) explains override order.

Use `/view-prompts` to inspect what is loaded, and edit files in your normal editor; [Usage](Usage#snippet-lifetime) says when each host reads them again. The viewer does not save or apply settings.

Agents without a nonblank authored prompt retain the host's default prompt. To compose guidance into such an agent, author its native prompt intentionally and place includes there.
