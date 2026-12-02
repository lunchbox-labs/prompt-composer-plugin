# Agent instructions

Read the applicable shared Lunchbox Labs standards before editing this repository:

- [Common agent guidance](https://github.com/lunchbox-labs/.github/blob/main/agent-guidance/common.md)
- [Workflow conventions](https://github.com/lunchbox-labs/.github/blob/main/agent-guidance/workflows.md)
- [npm package conventions](https://github.com/lunchbox-labs/.github/blob/main/agent-guidance/npm-packages.md)
- [Agent tooling conventions](https://github.com/lunchbox-labs/.github/blob/main/agent-guidance/agent-tooling.md)
- [State machine conventions](https://github.com/lunchbox-labs/.github/blob/main/agent-guidance/state-machines.md)

These documents must be read explicitly; GitHub does not automatically inherit them here.

## Layout

This repository is an npm workspace with one lockfile and two published packages released together at one version:

- `packages/core` (`@lunchbox-labs/prompt-composer-core`, private): discovery, include expansion, snippet capture, the host profiles in `src/host.ts` and one server and TUI adapter per plugin API generation, with the unit tests. It is never published and has no runtime dependency on a host package.
- `packages/opencode` (`@lunchbox-labs/opencode-prompt-composer`) and `packages/kilo` (`@lunchbox-labs/kilo-prompt-composer`): thin adapters that pass their host profile to the core and ship their host's examples in `docs/examples/`. Their build bundles the core with tsdown (`tsdown.config.mjs` at the root), keeping every other import external, so they don't depend on it.

OpenCode 2 and Kilo CLI speak different plugin APIs. The core's adapters are split by API generation, not by host: `src/v1` (config and tool hooks, which Kilo uses) and `src/v2` (transforms, session hooks and plugin RPC, which OpenCode 2 uses). Each exports `createServer` and `createTui`, and a host package's entries import the one for its host, so its bundle holds no other generation's adapter. Modules directly under `src` are shared by both generations and must compile against both hosts' types: the core's `tsconfig.json` checks them and `src/v2` against `@opencode/plugin`, and `src/v1/tsconfig.json` and `tests/v1/tsconfig.json` check them and `src/v1` against `@kilocode/plugin` with the Kilo package's nested `@opentui/*`. Keep typing honest: no casts between the hosts' plugin types.

Put where a host reads configuration and how it names itself in the host profile as data rather than in branches; behaviour that follows from the plugin API belongs in that generation's adapter. Export paths (`.`, `./server`, `./includes`, `./tui`) are the same in both host packages.

On generation 2 a transform must stay synchronous and must never throw (a throwing transform disables the plugin), the server part has no toast API and reports through `console` and the RPC definition in `src/v2/rpc.ts`, and nothing is kept at module scope. Command templates reach the plugin only as submitted prompts, so the `prompt` session hook expands every submitted prompt.

Each host package's plugin API, `@opentui/*` and `solid-js` dev dependencies stay on the exact versions its supported host provides (`tests/opencode-baseline.test.mjs`, `tests/kilo-baseline.test.mjs`); change them only together with the supported range in `tests/opencode.json` or `tests/kilo.json`. The core lists both hosts' plugin packages; npm hoists OpenCode's `@opentui/*` and keeps Kilo's in `packages/kilo/node_modules`.

Root `tests/` holds the package, native, example, release and baseline tests, and `tests/hosts.ts` describes each host for them, including its plugin API generation, which picks the package test's consumer and the native flow (`tests/native-v1.ts` or `tests/native-v2.ts`). Shared tooling and its configuration live at the root.

## Commands

`npm run check` runs static checks and the unit tests of every package. Run `npm run test:package` separately for packed-package validation of both hosts, and `npm run test:native` for native integration; set `NATIVE_HOST=kilo` for Kilo CLI, and `OPENCODE_TEST_VERSION` or `KILO_TEST_VERSION` for a version lane.

## Documentation

The GitHub wiki is published from `docs/wiki/`: the Wiki workflow replaces the wiki with that folder on every push to `main` that changes it, so edit pages there, never in the wiki itself. Each file is one page named after its filename, with `_Sidebar.md` as the sidebar; link pages by name, as in `[Usage](Usage)`. Keep in-depth user and developer guides in the wiki, and the root and package READMEs to a short introduction that links to them.

Write documentation for knowledgeable OpenCode and Kilo CLI users: explain plugin-specific concepts without host or package-install basics or unnecessary cautions. Keep installation examples simple and unversioned. Use short, relevant README snippets and put full, simple, realistic examples in each adapter's `docs/examples/`. Keep maintainer publishing and release-process walkthroughs out of the README and user pages; the wiki's Developer pages hold them, and release notes are still appropriate.

The plugin's state machines are documented in [docs/state-machines.md](docs/state-machines.md). Update it in the same PR as any change to their states, triggers or exits, with tests for each transition and failure path the change adds or alters.

## Contributor workflows

For authoring, diagnostics, examples, viewer or restart behavior changes, request an independent `opencode-user-review`, and `kilo-user-review` when Kilo CLI users are affected. For discovery, include expansion, native prompt ownership, skill-body or host integration changes, request an independent `composition-contract-review`. Use both when both areas change; skip unrelated roles. Give reviewers the diff/base and relevant test or runtime evidence.

Use `.agents/skills/native-package-verification/SKILL.md` for applicable package/native checks. These contributor workflows do not require the plugin or alter the shipped examples. The [agent tooling conventions](https://github.com/lunchbox-labs/.github/blob/main/agent-guidance/agent-tooling.md) cover the file layout, invocation in each tool and reviewer permissions.
