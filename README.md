# Prompt Composer

> [!WARNING]
> Prompt Composer is no longer maintained and has no release for OpenCode 2. Version 0.3 stays on npm for OpenCode 1 and Kilo CLI, without further updates.
>
> To share prompt text without it, reference files with `{file:path}` in strings in `opencode.jsonc` or `kilo.jsonc`, such as an agent's prompt; one string can hold several references. Markdown agents, commands and skills carry their own text.

Share reusable prompt text across native agents, commands and on-demand skills with explicit inline includes, in OpenCode and Kilo CLI.

| Host | Package |
| --- | --- |
| OpenCode | [`@lunchbox-labs/opencode-prompt-composer`](packages/opencode/) |
| Kilo CLI | [`@lunchbox-labs/kilo-prompt-composer`](packages/kilo/) |

Both packages are built from the shared source in [`packages/core`](packages/core/), which the build bundles into each of them; it is not published on its own. Each package README shows how to install it, and the [wiki](https://github.com/lunchbox-labs/prompt-composer-plugin/wiki) has the full guides.
