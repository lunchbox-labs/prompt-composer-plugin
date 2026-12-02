# Usage

Prompt Composer expands reusable text in native agent prompts, command templates and skill bodies of OpenCode and Kilo CLI. It requires Node 22.18+. The OpenCode package needs OpenCode 2.4.3 or newer, and the Kilo package is tested with Kilo CLI 7.8.x, starting at 7.8.27. Version 1.0 of the OpenCode package requires OpenCode 2; 0.3.x is the last release for OpenCode 1.

## Install

For OpenCode, add the package to `plugins` in `opencode.jsonc`. The one entry loads both the server part and the prompt viewer:

```jsonc
{ "plugins": ["@lunchbox-labs/opencode-prompt-composer"] }
```

For Kilo CLI, add the Kilo package to `plugin` in `kilo.jsonc`, and to `tui.jsonc` for the prompt viewer:

```jsonc
{ "plugin": ["@lunchbox-labs/kilo-prompt-composer"] }
```

Include syntax, snippet path rules and limits are the same on both hosts. Which directories are read, and which one wins, follows each host; [Discovery](Discovery) lists both. Where the hosts' plugin APIs differ, this page says so, and [Host differences](#host-differences) summarizes them. Examples use OpenCode's directories; Kilo reads `.kilocode` and `.kilo` in their place, and `~/.config/kilo` for global config, as [Discovery](Discovery) lists.

## Include reusable text

Put snippets in a `prompts/` directory, such as `.opencode/prompts/review/findings.md`. Include them at the desired position in an agent, command or skill body:

```markdown
Review the supplied changes.

{{include:review/findings.md}}

Distinguish observed behavior from assumptions.
```

References are relative `.md` or `.txt` filenames. Includes expand recursively against the same discovered prompt registry; each included file is trimmed at its edges. Surrounding text determines spacing. Write `\{{include:review/findings.md}}` to preserve a literal marker. [Discovery](Discovery) describes directory precedence, supported paths and limits.

Use `{{include?:personal/review.md}}` for optional guidance. If no discovered `prompts/` directory contains that file, the marker expands to nothing. For example, a developer can opt in by adding `~/.config/opencode/prompts/personal/review.md`. All other behavior matches `{{include:...}}`: an invalid path, an unreadable or invalid file, a cycle, or the include count or depth limit is a failing include, reported with a warning as [Problems](#problems) describes. Write `\{{include?:personal/review.md}}` to preserve the literal optional marker.

Keep all guidance in native bodies and snippet files. There is no Prompt Composer settings file, and plugin options are ignored with a warning. Agent metadata and command placeholders such as `$ARGUMENTS` and `$1` remain native. Agents with no nonblank authored prompt keep the host's default prompt.

## Where includes expand

### OpenCode

- **Agents**: in each loaded agent's `system` prompt, which for a Markdown agent is the file's body.
- **Skills**: in the body of each skill OpenCode loads from a file, so the `skill` tool and an `@skill-id` mention both receive the composed text. That includes skills pulled from a skill URL, which OpenCode stores as files. A skill that exists only in OpenCode's registry, such as a built-in skill or one an MCP server provides, is never composed.
- **Commands and prompts**: in every prompt submitted to a session. OpenCode gives a plugin a command's template only as the prompt the command submits, so that is where a command's includes expand. [What is expanded in a submitted prompt](#what-is-expanded-in-a-submitted-prompt) lists everything this covers.

Other plugins can add or rewrite agents and skills. Prompt Composer keeps its own edit after theirs so their text is composed too. If agents or skills keep changing after it, Prompt Composer stops after three attempts in ten seconds or twelve in five minutes, names the affected agents or skills in a warning, and tries again once that time has passed. Another plugin that also insists on running last causes this, and so can a local plugin listed after Prompt Composer that is reloaded on every save: OpenCode then starts the plugins after the changed one again, its own configuration among them, while Prompt Composer keeps running and has to move behind them. List that plugin before Prompt Composer in `plugins`, so that a reload starts Prompt Composer again too. Where that is not possible, as when Prompt Composer is in the global `opencode.jsonc` and the plugin in the project's, load the plugin from a `plugins/` directory such as `.opencode/plugins/`: OpenCode activates those before every listed plugin.

### What is expanded in a submitted prompt

OpenCode passes every prompt it admits to a session through the plugin, and does not say where the prompt came from. Includes therefore expand in:

- text you type or paste;
- a command's template, after OpenCode has put in its arguments and the output of its `` !`command` `` shell syntax, so markers in the arguments and in that output expand as well;
- the prompt a subtask command or the model gives a subagent;
- prompts from MCP prompt commands, automations and other plugins.

They do not expand in tool output, in the result of an interactive `!` shell command, in a subagent's report or in the contents of an `@file` attachment.

Write `\{{include:name.md}}` to send a marker as written. The backslash is used up once: a prompt restored by undo or revert holds the marker without it, and so does a marker the model copies into a subagent's prompt. Shell output in a command cannot be escaped where it is written, so a command such as `` !`git diff` `` expands markers in a diff of prompt files. Have the agent run the command itself, or escape the output in the command: `` !`git diff | sed 's/{{include/\\{{include/g'` ``.

Because the text may be pasted or generated, a submitted prompt is treated more carefully than an authored one. An include that fails in the prompt's own text stays as written, with a warning. An absent optional include expands to nothing in a submitted prompt too; write `\{{include?:...}}` to send it as written. The 256 KiB limit applies to what the includes add, not to the prompt you send. An include inside a snippet behaves as it does everywhere.

OpenCode substitutes `$ARGUMENTS`, `$1` and shell syntax before the plugin sees the prompt. Keep them in the command template: inside a snippet they are sent as written, and OpenCode appends the arguments to a template that has no placeholder of its own. A marker such as `{{include:review/$1.md}}` in a template selects a snippet by argument.

Mentions such as `@file` that follow an expanded include are moved with their text. The TUI counts their positions in screen cells, so after an include that expands to wide characters or tabs, a restored prompt may highlight them slightly off.

### Kilo CLI

- **Agents and commands**: in agent prompts and command templates when Kilo loads its configuration. Disabled agents keep their existing text.
- **Skills**: in the body the native `skill` tool returns. Automatically generated skill slash commands do not pass through that hook and do not expand includes; running one that contains include markers shows a warning once per skill. Kilo's built-in skills, which Kilo frames without a base directory or file list, expand too.

Skill discovery and permissions remain the host's responsibility on both hosts.

## Snippet lifetime

On OpenCode, prompt files are read again whenever a prompt is submitted and whenever `/view-prompts` opens. When a snippet was edited, added or removed, agents and skills are rebuilt with the new text before that prompt is sent, so no restart is needed. If prompt files cannot be read again, the snippets that loaded last stay in use and an error toast says so. OpenCode itself reloads edited agent, command and skill files.

On Kilo, the plugin captures the project's winning snippet files when it first initializes in the server process, including snippets first used by later skill calls. Edits, additions and removals are visible after restarting that process. Instance disposal alone does not refresh snippets, except that a capture that failed is retried. Restart the Kilo server after editing snippets or native prompt definitions.

## Problems

Include problems never stop a prompt from loading. A failing include expands to nothing, a malformed marker stays as written, and a prompt over the 256 KiB limit, or one with nothing left once failed includes are left out, keeps its native text; other agents, commands and skills compose normally. A warning toast names the consumer and shows the first problem with its logical include chain and, for nested snippets, the snippet position. If the prompts directories cannot be read at all, an error toast appears and everything keeps its native text. Diagnostics omit prompt bodies.

On Kilo, the Kilo log lists every problem.

On OpenCode, **Problems** in `/view-prompts` lists every current problem in full, and those of the last submitted prompt with the time it was sent and the escape syntax, so a toast you missed is not lost. A later prompt with a problem replaces them, whichever session sent it, and the next prompt without one in the same session clears them; prompts that subagents and other plugins submit in their own sessions leave them listed. The toasts come from the plugin's TUI part: it shows the current problems when it starts or reconnects, keeps a toast up for fifteen seconds and shows notices that arrive together in one toast, cut to one toast's length with a pointer to **Problems**. A problem in a submitted prompt names "the submitted prompt (typed text or a command's template)" as its consumer and ends with the escape syntax. Clients without the TUI part, such as `opencode run` and the desktop app, show no notices.

The server part also writes each problem to its standard error, on lines that start with `[prompt-composer]`. OpenCode's log file does not hold them and the background server discards them; they appear in the terminal of a foreground `opencode serve`, or with `opencode --standalone --print-logs`.

## View loaded prompts

Run `/view-prompts` and select a component to read its full loaded text in a scrollable viewer. Text over 65,536 characters, or with a line over 4,096 characters, opens as a list of parts. Escape returns to the previous view.

- On OpenCode, choose **Agents**, **Skills** or **Problems**. Agents that OpenCode marks hidden are left out until you choose **Show hidden agents**, and OpenCode remembers that choice. An agent without its own prompt is labeled as using the default prompt, and a skill whose body has not loaded yet, as an MCP skill's before its first use, says so in place of its text. **Problems** shows what [Problems](#problems) describes. There is no command list, because OpenCode does not give plugins command templates; a command's includes expand when it is submitted.
- On Kilo, choose **Agents** or **Commands**. Configured agents appear by default; **Show built-in agents** includes native defaults, and Kilo remembers that choice. Disabled agents and native fallbacks are labeled. Skills are omitted because Kilo does not expose their composed bodies for this view.

The viewer shows loaded text without executing command syntax, expanding markers again, changing files or sending a model request. It does not show the full model request.

## Includes and native file references

OpenCode and Kilo substitute `{file:path}` inside JSON configuration strings before plugins run. The reference is not recursive and has no escape. Use it to load one whole prompt from a file. On Kilo, the path resolves relative to the configuration file or `~/`, and a missing file fails configuration loading.

Includes also work inside Markdown agent, command and skill bodies. They expand recursively, resolve against discovered `prompts/` directories and accept the `\{{include:...}}` escape. A prompt loaded through `{file:}` can contain includes because the plugin receives the substituted text. Optional includes have no `{file:}` equivalent.

## Host differences

| | OpenCode | Kilo CLI |
| --- | --- | --- |
| Registration | `plugins` in `opencode.jsonc` | `plugin` in `kilo.jsonc` and in `tui.jsonc` |
| Agent prompts | Composed when agents load | Composed when the configuration loads |
| Command templates | Composed in the prompt the command submits | Composed when the configuration loads |
| Typed prompts | Includes expand | Sent as written |
| Skills | Composed when skills load | Composed in the `skill` tool's result |
| Edited snippets | Read at the next prompt | Read after a server restart |
| Failing include | Left out; stays as written in a submitted prompt | Left out |
| `/view-prompts` | Agents, skills and problems | Agents and commands |
| Viewer choice | **Show hidden agents** | **Show built-in agents**; disabled agents are labeled |
| Generated skill slash commands | Not applicable: skills are composed where they load | Not expanded, with a warning |
| Notices | Toasts from the TUI part; all problems in `/view-prompts` | Toasts from the server; all problems in the Kilo log |
| Prompt directories | See [Discovery](Discovery#opencode) | See [Discovery](Discovery#kilo-cli) |

## Examples

Each package ships the same two examples, laid out for its host:

- Review guidance shares a findings format between an agent and command: [OpenCode](https://github.com/lunchbox-labs/prompt-composer-plugin/tree/main/packages/opencode/docs/examples/review), [Kilo](https://github.com/lunchbox-labs/prompt-composer-plugin/tree/main/packages/kilo/docs/examples/review).
- On-demand verification loads a checklist through a skill: [OpenCode](https://github.com/lunchbox-labs/prompt-composer-plugin/tree/main/packages/opencode/docs/examples/skill-guidance), [Kilo](https://github.com/lunchbox-labs/prompt-composer-plugin/tree/main/packages/kilo/docs/examples/skill-guidance).
- [Migration](Migration) covers upgrading the OpenCode package to 1.0 and older Prompt Composer settings.
