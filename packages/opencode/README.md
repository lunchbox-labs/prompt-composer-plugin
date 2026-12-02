# OpenCode Prompt Composer

Share reusable prompt text across native OpenCode agents, commands and on-demand skills with explicit inline includes.

Requires Node **22.18+** and OpenCode **2.4.3** or newer. Version 1.0 requires OpenCode 2; 0.3.x is the last release for OpenCode 1.

## Install

Add the package to `plugins` in `opencode.jsonc`. The one entry loads both the server part and the prompt viewer:

```jsonc
{ "plugins": ["@lunchbox-labs/opencode-prompt-composer"] }
```

## Include shared text

Write shared text in `.opencode/prompts/review.md`:

```markdown
Check the implementation and report actionable findings with evidence.
```

Include it where it belongs in an agent prompt, command template or skill body:

```markdown
Review the supplied changes.

{{include:review.md}}

Distinguish observed behavior from assumptions.
```

Use `{{include?:personal/review.md}}` for an include that may be absent, and run `/view-prompts` to read the loaded agent prompts and skills. A command's includes expand in the prompt it submits, and so do includes in a prompt you type or paste; write `\{{include:review.md}}` to send a marker as written. Edited snippets are read again at the next prompt, without a restart. A problem with an include shows a warning toast and never stops a prompt from loading; `/view-prompts` lists every current problem, and [Usage](https://github.com/lunchbox-labs/prompt-composer-plugin/wiki/Usage#problems) describes what is kept.

## Documentation

The [wiki](https://github.com/lunchbox-labs/prompt-composer-plugin/wiki) has the full guides:

- [Usage](https://github.com/lunchbox-labs/prompt-composer-plugin/wiki/Usage): includes, optional includes, where they expand, the prompt viewer and native file references.
- [Discovery](https://github.com/lunchbox-labs/prompt-composer-plugin/wiki/Discovery): prompt directories, precedence and limits.
- [Migration](https://github.com/lunchbox-labs/prompt-composer-plugin/wiki/Migration): upgrading to 1.0, and older Prompt Composer settings.
- [Developer](https://github.com/lunchbox-labs/prompt-composer-plugin/wiki/Developer): development, compatibility testing and publishing.

[Review guidance](docs/examples/review/) and [On-demand verification](docs/examples/skill-guidance/) are runnable example projects, each with a walkthrough. Published versions are listed on [npm](https://www.npmjs.com/package/@lunchbox-labs/opencode-prompt-composer?activeTab=versions).
