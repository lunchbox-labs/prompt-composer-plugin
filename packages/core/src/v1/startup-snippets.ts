import { resolve } from "node:path";
import type { DiscoveryContext } from "../discovery.ts";
import {
  type CapturedSnippets,
  captureSnippets,
  discoveryEnvironment,
} from "../snippets.ts";

export type { Expand } from "../snippets.ts";
export type StartupSnippets = Pick<CapturedSnippets, "expand" | "warnings">;

// Native instance disposal reruns factories but keeps the same imported module.
const snapshots = new Map<string, Promise<StartupSnippets>>();

/** Capture all winning raw snippets once, including files first used by later skills/profiles. */
export function startupSnippets(
  context: DiscoveryContext,
): Promise<StartupSnippets> {
  const { host } = context;
  const normalized = {
    directory: resolve(context.directory),
    worktree: resolve(context.worktree),
    host,
  };
  // The whole profile, so two profiles that read different directories never
  // share a capture.
  const key = JSON.stringify([host, normalized.directory, normalized.worktree]);
  const previous = snapshots.get(key);
  if (previous !== undefined) {
    return previous;
  }
  const loaded = captureSnippets(
    normalized,
    discoveryEnvironment(host),
    `Restart ${host.name} once edits settle.`,
  );
  snapshots.set(key, loaded);
  // Hooks report a failed capture on use. Forget it so the next instance
  // reload captures again instead of keeping the failure until restart.
  loaded.catch(() => {
    if (snapshots.get(key) === loaded) {
      snapshots.delete(key);
    }
  });
  return loaded;
}
