# Prompt Composer

Share reusable text across native agents, commands and on-demand skills with explicit inline includes, in OpenCode and Kilo CLI. These guides describe the current repository; published packages may differ.

| Host | Package | Versions |
| --- | --- | --- |
| OpenCode | `@lunchbox-labs/opencode-prompt-composer` | [npm](https://www.npmjs.com/package/@lunchbox-labs/opencode-prompt-composer?activeTab=versions) |
| Kilo CLI | `@lunchbox-labs/kilo-prompt-composer` | [npm](https://www.npmjs.com/package/@lunchbox-labs/kilo-prompt-composer?activeTab=versions) |

Both packages share include syntax, snippet path rules and limits, and are released together at one version. Each reads its own host's directories in that host's order, as [Discovery](Discovery) lists. OpenCode 2 and Kilo CLI have different plugin APIs, so where and when includes expand differs between them; [Usage](Usage#host-differences) summarizes the differences.

## User documentation

- [Usage](Usage): installation, inline includes, the read-only prompt viewer and runnable examples.
- [Discovery](Discovery): prompt directories, precedence and limits for each host.
- [Migration](Migration): upgrade the OpenCode package to 1.0, and replace older prompt settings with native inline includes.

## Developer documentation

- [Developer](Developer): workspace layout, development and compatibility testing.
- [Publishing](Publishing): trusted publisher setup and the release workflow.
