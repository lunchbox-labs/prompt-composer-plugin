# Developer documentation

For contributors and maintainers working on Prompt Composer:

- [Workspace layout](#workspace-layout), [local builds and checks](#build-a-local-package): the packages, local builds, runtime boundaries and compatibility checks.
- [Publishing](Publishing): trusted publisher setup and the release workflow.

The plugin's state machines are documented in [docs/state-machines.md](https://github.com/lunchbox-labs/prompt-composer-plugin/blob/main/docs/state-machines.md). These wiki pages are published from [docs/wiki](https://github.com/lunchbox-labs/prompt-composer-plugin/tree/main/docs/wiki) on every push to `main` that changes them; change them there.

The repository's [AGENTS.md](https://github.com/lunchbox-labs/prompt-composer-plugin/blob/main/AGENTS.md) and linked shared standards remain the authoritative machine instructions. Runnable examples and the license stay in the repository and the published adapter packages. [User documentation](Home#user-documentation) covers installation and everyday use.

Prompt Composer's include safety engine and generation-1 dialog navigation originated in the MIT-licensed [Config Composer](https://github.com/lunchbox-labs/opencode-config-composer) project. Configuration composition belongs to Config Composer, and inline prompt inclusion to Prompt Composer.

## Workspace layout

The repository is an npm workspace with one lockfile. Its two host packages are released together at one version, and both are built from a private core:

| Directory | Package | Contents |
| --- | --- | --- |
| `packages/core` | `@lunchbox-labs/prompt-composer-core` (private, not published) | Discovery, include expansion, snippet capture, one server and TUI adapter per plugin API generation, the host profiles in `src/host.ts`, and the unit tests |
| `packages/opencode` | `@lunchbox-labs/opencode-prompt-composer` | The OpenCode adapter and its examples |
| `packages/kilo` | `@lunchbox-labs/kilo-prompt-composer` | The Kilo CLI adapter and its examples |

A host profile holds where a host reads configuration and how it names itself, as data: the product name in messages, the global and project config directories, how far up the project search goes and which project directory wins, the home and managed system directories, the environment variables and how a custom config directory is used, whether the home directory is trimmed and line breaks are removed from `XDG_CONFIG_HOME` (Kilo only), and the metadata of built-in skills.

OpenCode 2 and Kilo speak different plugin APIs, so the core holds one adapter per API generation, named by generation rather than by host:

| Directory | Plugin API | Typed against | Bundled into |
| --- | --- | --- | --- |
| `src/v1` | Hooks on a loaded config (`config`, `tool.execute.after`), TUI `api` object | `@kilocode/plugin` | The Kilo package |
| `src/v2` | Transforms, session hooks and plugin RPC on a `setup` context, TUI `setup` context | `@opencode/plugin` | The OpenCode package |

Everything else in `src` is shared by both: discovery, the include engine, snippet capture, composition outcomes, preview splitting and the text viewer. Each adapter exports `createServer` and `createTui`, which take a host profile; a host package's entries import the adapter for its host's generation and pass its profile. The core has no runtime dependency on a host package, and each built package contains only its own generation's adapter.

The core's `tsconfig.json` typechecks the shared modules and `src/v2` against `@opencode/plugin` 2.4.3 with `@opentui/*` 0.9.9, which npm hoists to the root. `src/v1/tsconfig.json` and `tests/v1/tsconfig.json` typecheck the generation-1 adapter, with the shared modules it imports, against `@kilocode/plugin` 7.8.40 and the Kilo package's nested `@opentui/*` 0.5.11. So `npm run check:static` fails when a shared module stops matching either host's API, and neither host package casts the core's plugin types.

Each adapter's `npm run build` bundles the core into it with [tsdown](https://tsdown.dev/), using the shared [`tsdown.config.mjs`](https://github.com/lunchbox-labs/prompt-composer-plugin/blob/main/tsdown.config.mjs). The `server`, `includes` and `tui` entries build to `dist/<entry>.js` and `dist/<entry>.d.ts` in one build, so each core module is emitted once per package: a module that more than one entry uses, such as the include engine and its error classes, goes to a shared chunk rather than being copied into each entry. The build also fails when an entry's declaration file declares no exports. Every other import stays external: Node built-ins, the host's `@opentui/core` that the viewer loads on demand, and the host plugin types in the declarations. The build fails if it would bundle anything from `node_modules` or emit any other import. npm links the core into the root `node_modules` as a workspace, so the adapters list no dependency on it, and the published manifests name no package that isn't on npm.

The [baseline tests](https://github.com/lunchbox-labs/prompt-composer-plugin/tree/main/tests) check each host's pins in the manifests and lockfile. Linting, formatting, TypeScript settings and the integration tests are shared at the root, and `tests/hosts.ts` describes each host for them, including its plugin API generation.

## Build a local package

Use the committed npm lockfile. CI uses Node 24; the packages require Node 22.18 or later.

```sh
npm ci
npm run build
npm pack --workspace packages/opencode --workspace packages/kilo
```

`npm run build` builds both adapters. Install the tarball for your host into a separate directory; it has no dependency to install alongside it. Register that installed adapter's absolute directory in `plugins` in `opencode.jsonc`, or in `plugin` in `kilo.jsonc` and, when testing the viewer, `tui.jsonc`. The host selects the corresponding server or TUI export. This exercises a local candidate without publishing it.

## Runtime boundaries

Composition degrades instead of failing on both generations: a failing include expands to nothing, a malformed marker stays literal, and a consumer over the 256 KiB limit or left empty keeps its native text, each with a notice that the server part also logs. A prompt a user submitted on generation 2 is the exception: a failing include in its own text stays as written, as does an optional one whose snippet is absent, and its limit bounds what the includes add. Past the include count limit, only the first limit problem is reported. Consumers compose independently, hooks and transforms do not reject or throw, and discovery used by snippet capture skips unusable entries. The separately exported `includes` API reads files when called, and it and discovery without a skip callback keep their strict behavior.

### Generation 2 (OpenCode)

The server part composes agent `system` prompts and skill bodies in synchronous transforms that expand from snippets held in memory. OpenCode replays transforms in registration order and registers its own config transforms after every plugin's `setup`, so the plugin checks, on the host's update events and at each prompt, that nothing loaded include markers after its transform ran, and registers a new transform, which the host puts last, before it disposes the earlier one, so agents and skills are never rebuilt without it or with both composing. Moves are limited by a short and a longer time window, neither of them final, a skill that exists only in the host's registry (`skill://`, built-in and MCP skills) is left alone, and a transform never throws, because a throwing transform disables the plugin.

Command templates are not editable through the plugin API, so the `prompt` session hook expands includes in every submitted prompt. The same hook, and the `status` RPC method the TUI part calls, read prompt files again first and reload agents and skills when the capture's digest changed. A failed re-read, or one that takes more than five seconds, keeps the last capture; a slow read is used by the first check after it finishes and is not waited for twice. The hook also moves the mentions of a prompt's attachments by the length its expansion added before them.

The server part cannot show toasts. It writes to the server's standard error with `console` under a `[prompt-composer]` prefix, which OpenCode's log file does not hold, and publishes notices through the plugin's RPC definition (`src/v2/rpc.ts`), which the TUI part shows as toasts. The `status` method returns every current problem in full for the viewer's **Problems** entry. The server's event subscription delivers every location's events, so the plugin ignores those of other locations. The TUI part reads agents and skills from the client's data layer; it does not write files or execute prompts. No state is kept at module scope, so each `setup` starts fresh.

### Generation 1 (Kilo)

The server composes native agent and command bodies through the config hook and skill bodies through the skill tool's after hook. It preserves host metadata and publishes no partially composed config. The TUI reads loaded config and agent metadata; it does not write files or execute prompts.

Startup snippet capture is shared by normalized project context for the lifetime of the imported module. Instance disposal can rerun plugin factories without resetting that capture; a fresh process loads changed snippets. A failed capture is not cached, so the next plugin factory captures again.

The skill parser isolates the body from native framing and leaves names, directories and sampled filenames literal. When include markers are present, truncated output, unknown or ambiguous framing, or missing or invalid native name and directory metadata leaves the native output unchanged so the skill still loads; a warning toast explains that its includes were not expanded. Kilo's built-in skills, whose metadata `dir` is `builtin`, use a shorter wrapper without the sampled-file footer, and only a profile that names that directory accepts it. Exact wrapper strings in tests protect this host boundary.

## Checks

| Command | Coverage |
| --- | --- |
| `npm run check` | Typechecking, lint, formatting and the unit tests of every package |
| `npm run test:package` | For each host: installation of the packed package outside the workspace, every export's runtime use and declarations, and that the package neither depends on nor installs the core and inlines no third-party code |
| `npm run test:native` | The real host with the packed package, for the host in `NATIVE_HOST` |

`npm run test:native` runs OpenCode by default; set `NATIVE_HOST=kilo` for Kilo CLI. `tests/native.integration.ts` picks the flow for the host's plugin API generation, and both use isolated configuration and download the host:

- `tests/native-v2.ts` (OpenCode) starts the server with the packed package as a local plugin and checks, through the server's HTTP API, that agents and skills are composed, that the plugin's `status` RPC method answers, that an edited or removed snippet takes effect without a restart, and that the `prompt` hook expands a typed prompt and a command's template with arguments, keeps an escaped marker, leaves a failing include as written and moves the mentions of a prompt's attachments, reading the stored user message back. Typed prompts are admitted without waking the agent and no provider is configured, so it needs no model credentials, and it does not drive the terminal viewer.
- `tests/native-v1.ts` (Kilo) covers npm plugin loading, skill execution through a local model fixture, process restart and the terminal viewer. It disables telemetry, limits both the primary and the small model to the fixture provider, and verifies the ripgrep prerequisite. Some viewer checks replace rendering, while the PTY/ConPTY path exercises real terminal interaction and asserts that browsing sends no model request. Preserve both layers.

Tests should protect observable behavior, safety boundaries and host contracts. Use existing representative paths instead of duplicating wording or increasing test counts. The [shared standards](https://github.com/lunchbox-labs/.github/blob/main/agent-guidance/common.md#meaningful-tests) define the testing policy.

## Host compatibility

The authoritative ranges and floors live in [tests/opencode.json](https://github.com/lunchbox-labs/prompt-composer-plugin/blob/main/tests/opencode.json) and [tests/kilo.json](https://github.com/lunchbox-labs/prompt-composer-plugin/blob/main/tests/kilo.json); they are separate from pinned SDK/build dependencies and are not shipped in the packages. No host runtime engine restriction is declared.

| Host | CLI package | Version lane variable |
| --- | --- | --- |
| OpenCode | `@opencode/cli` | `OPENCODE_TEST_VERSION` |
| Kilo CLI | `@kilocode/cli` | `KILO_TEST_VERSION` |

By default, native tests fetch fresh canonical metadata for the host's CLI package, choose the newest stable version in that range and install the exact platform binary. They verify the actual CLI version and fail on registry or artifact errors instead of using stale fallback versions. Set the lane variable to `floor` for the configured floor, or to an exact version inside the range.

[Check CI](https://github.com/lunchbox-labs/prompt-composer-plugin/blob/main/.github/workflows/check.yml) covers Linux and Windows, both hosts, and latest-compatible and floor versions.

Each package's plugin API dev dependencies (`@opencode/plugin` and `@opencode/theme` 2.4.3, or `@kilocode/plugin` and `@kilocode/sdk` 7.8.40), and its `@opentui/*` and `solid-js` dev dependencies, stay on exact versions that match what its host provides; the core lists both hosts' plugin packages, and the baseline tests enforce them. Other dependencies use version ranges, and `package-lock.json` decides what CI installs. Shared tooling at the root uses `^`, except TypeScript and Prettier, which use `~` because their minor releases change type checking and formatting. The npm version in the Release workflow's publish job also stays exact.
