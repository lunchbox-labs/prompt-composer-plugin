# Prompt Composer

> [!WARNING]
> Prompt Composer is no longer maintained and has no release for OpenCode 2. Version 0.3 stays on npm for OpenCode 1 and Kilo CLI, without further updates. To share prompt text without it, reference files with `{file:path}` in configuration strings, as [Includes and native file references](Usage#includes-and-native-file-references) describes; one string can hold several references.

Share reusable text across native agents, commands and on-demand skills with explicit inline includes, in OpenCode and Kilo CLI. These guides describe the current repository; published packages may differ.

| Host | Package | Versions |
| --- | --- | --- |
| OpenCode | `@lunchbox-labs/opencode-prompt-composer` | [npm](https://www.npmjs.com/package/@lunchbox-labs/opencode-prompt-composer?activeTab=versions) |
| Kilo CLI | `@lunchbox-labs/kilo-prompt-composer` | [npm](https://www.npmjs.com/package/@lunchbox-labs/kilo-prompt-composer?activeTab=versions) |

Both packages behave the same way and are released together at one version. They differ only in the host's configuration directories, environment variables and product name.

## User documentation

- [Usage](Usage): installation, inline includes, the read-only prompt viewer and runnable examples.
- [Discovery](Discovery): prompt directories, precedence and limits for each host.
- [Migration](Migration): replace older prompt settings with native inline includes.

## Developer documentation

- [Developer](Developer): workspace layout, development and compatibility testing.
- [Publishing](Publishing): trusted publisher setup and the release workflow.
