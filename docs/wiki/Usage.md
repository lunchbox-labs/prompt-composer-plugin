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

Include syntax, discovery rules and limits are the same on both hosts. Where the hosts' plugin APIs differ, this page says so, and [Host differences](#host-differences) lists every difference. Examples use OpenCode's directories; Kilo reads `.kilocode` and `.kilo` in their place, and `~/.config/kilo` for global config, as [Discovery](Discovery) lists.

## Include reusable text

Put snippets in a `prompts/` directory, such as `.opencode/prompts/review/findings.md`. Include them at the desired position in an agent, command or skill body:

```markdown
Review the supplied changes.

{{include:review/findings.md}}

Distinguish observed behavior from assumptions.
```

References are relative `.md` or `.txt` filenames. Includes expand recursively against the same discovered prompt registry; each included file is trimmed at its edges. Surrounding text determines spacing. Write `\{{include:review/findings.md}}` to preserve a literal marker. [Discovery](Discovery) describes directory precedence, supported paths and limits.

Use `{{include?:personal/review.md}}` for optional guidance. If no discovered `prompts/` directory contains that file, the marker expands to nothing. For example, a developer can opt in by adding `~/.config/opencode/prompts/personal/review.md`. All other behavior matches `{{include:...}}`: an invalid path, an unreadable or invalid file, a cycle, or the include count or depth limit leaves that include out with a warning. Write `\{{include?:personal/review.md}}` to preserve the literal optional marker.

Keep all guidance in native bodies and snippet files. There is no Prompt Composer settings file, and plugin options are ignored with a warning. Agent metadata and command placeholders such as `$ARGUMENTS` and `$1` remain native. Agents with no nonblank authored prompt keep the host's default prompt.

## Where includes expand

### OpenCode

- **Agents**: in each loaded agent's `system` prompt, which for a Markdown agent is the file's body.
- **Skills**: in each loaded skill's body, so the `skill` tool and an `@skill-id` mention both receive the composed text. A skill whose body OpenCode fetches only when it is used, such as one from a skill URL, is not composed.
- **Commands and prompts**: in every prompt submitted to a session. OpenCode gives a plugin a command's template only as the prompt the command submits, after it has filled in arguments and shell output, so that is where a command's includes expand. A prompt you type is expanded the same way, as are markers that arrive through a command's arguments or shell output. Write `\{{include:name.md}}` to send a marker as written.

Other plugins can add or rewrite agents and skills. Prompt Composer keeps its own edit after theirs so their text is composed too. If another plugin keeps overriding it, Prompt Composer stops after three attempts in ten seconds, names the affected agents or skills in a warning, and tries again later.

### Kilo CLI

- **Agents and commands**: in agent prompts and command templates when Kilo loads its configuration. Disabled agents keep their existing text.
- **Skills**: in the body the native `skill` tool returns. Automatically generated skill slash commands do not pass through that hook and do not expand includes; running one that contains include markers shows a warning once per skill. Kilo's built-in skills, which Kilo frames without a base directory or file list, expand too.

Skill discovery and permissions remain the host's responsibility on both hosts.

## Snippet lifetime

On OpenCode, prompt files are read again whenever a prompt is submitted and whenever `/view-prompts` opens. When a snippet was edited, added or removed, agents and skills are rebuilt with the new text before that prompt is sent, so no restart is needed. If prompt files cannot be read again, the snippets that loaded last stay in use and an error toast says so. OpenCode itself reloads edited agent, command and skill files.

On Kilo, the plugin captures the project's winning snippet files when it first initializes in the server process, including snippets first used by later skill calls. Edits, additions and removals are visible after restarting that process. Instance disposal alone does not refresh snippets, except that a capture that failed is retried. Restart the Kilo server after editing snippets or native prompt definitions.

## Problems

Include problems never stop a prompt from loading. A failing include expands to nothing, a malformed marker stays as written, and a prompt over the 256 KiB limit, or one with nothing left once failed includes are left out, keeps its native text; other agents, commands and skills compose normally. A warning toast names the consumer and shows the first problem with its logical include chain and, for nested snippets, the snippet position; the host's log lists every problem. If the prompts directories cannot be read at all, an error toast appears and everything keeps its native text. Diagnostics omit prompt bodies.

On OpenCode the toasts come from the plugin's TUI part, which also shows the current problems when it starts or reconnects, and the server's log lines start with `[prompt-composer]`. A problem in a submitted prompt names "the submitted prompt" as its consumer.

## View loaded prompts

Run `/view-prompts` and select a component to read its full loaded text in a scrollable viewer. Text over 65,536 characters, or with a line over 4,096 characters, opens as a list of parts. Escape returns to the previous view.

- On OpenCode, choose **Agents** or **Skills**. Agents that OpenCode marks hidden are left out until you choose **Show hidden agents**, and OpenCode remembers that choice. An agent without its own prompt is labeled as using the default prompt, and a skill whose body is fetched on use says so in place of its text. There is no command list, because OpenCode does not give plugins command templates; a command's includes expand when it is submitted.
- On Kilo, choose **Agents** or **Commands**. Configured agents appear by default; **Show built-in agents** includes native defaults, and Kilo remembers that choice. Disabled agents and native fallbacks are labeled. Skills are omitted because Kilo does not expose their composed bodies for this view.

The viewer shows loaded text without executing command syntax, expanding markers again, changing files or sending a model request. It does not show the full model request.

## Includes and native file references

OpenCode and Kilo substitute `{file:path}` inside JSON configuration strings before plugins run. The reference is not recursive and has no escape. Use it to load one whole prompt from a file.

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
| `/view-prompts` | Agents and skills | Agents and commands |
| Prompt directories | See [Discovery](Discovery#opencode) | See [Discovery](Discovery#kilo-cli) |

## Examples

Each package ships the same two examples, laid out for its host:

- Review guidance shares a findings format between an agent and command: [OpenCode](https://github.com/lunchbox-labs/prompt-composer-plugin/tree/main/packages/opencode/docs/examples/review), [Kilo](https://github.com/lunchbox-labs/prompt-composer-plugin/tree/main/packages/kilo/docs/examples/review).
- On-demand verification loads a checklist through a skill: [OpenCode](https://github.com/lunchbox-labs/prompt-composer-plugin/tree/main/packages/opencode/docs/examples/skill-guidance), [Kilo](https://github.com/lunchbox-labs/prompt-composer-plugin/tree/main/packages/kilo/docs/examples/skill-guidance).
- [Migration](Migration) covers upgrading the OpenCode package to 1.0 and older Prompt Composer settings.
