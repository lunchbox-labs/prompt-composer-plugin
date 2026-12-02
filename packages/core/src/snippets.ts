import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  type DiscoveredPrompt,
  type DiscoveryContext,
  configHome,
  discoverPrompts,
  hostHome,
} from "./discovery.ts";
import {
  type PromptDependency,
  type SkippedInclude,
  SnippetChangedError,
  type SubmittedText,
  expandWithLoadedReader,
  expandWithReader,
  readSnippet,
} from "./include-core.ts";
import { mapBounded } from "./bounded.ts";
import { SettingsError, errorMessage } from "./errors.ts";
import type { Host } from "./host.ts";
import { verifyInventory, verifyReads } from "./read-consistency.ts";

export type Expand = (
  text: string,
  consumer: string,
  skip: SkippedInclude,
) => Promise<string>;
export type ExpandLoaded = (
  text: string,
  consumer: string,
  skip: SkippedInclude,
  submitted?: SubmittedText,
) => string;
export interface CapturedSnippets {
  expand: Expand;
  /** The same expansion without yielding, for callers that must stay synchronous. */
  expandLoaded: ExpandLoaded;
  /** What capture left out or could not confirm; composition still uses the rest. */
  warnings: readonly string[];
  /**
   * Changes whenever a later capture would expand or warn differently.
   * Computed on request: only a caller that captures again compares it.
   */
  digest: () => string;
}
type Captured = { source: PromptDependency } | { error: unknown };
interface FailedRead {
  reference: string;
  source: DiscoveredPrompt;
  error: unknown;
}

const CAPTURE_ATTEMPTS = 3;

async function read(
  reference: string,
  source: DiscoveredPrompt,
): Promise<Captured> {
  try {
    return { source: await readSnippet(reference, source) };
  } catch (error) {
    // An unused invalid file must not prevent otherwise valid composition.
    return { error };
  }
}

/**
 * A read that failed because an editor was saving the file at that moment
 * succeeds, or fails differently, when read again. Only a failure that repeats
 * unchanged is kept in the capture.
 */
async function verifyFailedReads(failed: readonly FailedRead[]): Promise<void> {
  await mapBounded(failed, async ({ reference, source, error }) => {
    const changedWhileReading = () =>
      new SettingsError(
        `Prompt input changed: ${source.path}. Retry composition.`,
      );
    if (error instanceof SnippetChangedError) {
      throw changedWhileReading();
    }
    const again = await read(reference, source);
    if (
      "source" in again ||
      errorMessage(again.error) !== errorMessage(error)
    ) {
      throw changedWhileReading();
    }
  });
}

async function captureOnce(
  context: DiscoveryContext,
  environment: NodeJS.ProcessEnv,
  retryAdvice: string,
  skip: (warning: string) => void,
): Promise<{
  expand: Expand;
  expandLoaded: ExpandLoaded;
  identity: unknown;
  changed?: unknown;
}> {
  const inventory = await discoverPrompts(context, environment, skip);
  const entries = [...inventory.files];
  const loaded = await mapBounded(entries, ([reference, source]) =>
    read(reference, source),
  );
  const captured = new Map<string, Captured>();
  const reads: PromptDependency[] = [];
  const failedReads: FailedRead[] = [];
  for (const [index, [reference, source]] of entries.entries()) {
    const entry = loaded[index];
    captured.set(reference, entry);
    if ("source" in entry) {
      reads.push(entry.source);
    } else {
      failedReads.push({ reference, source, error: entry.error });
    }
  }
  // Detect edits to early reads, reads that failed mid-save, and discovery
  // changes before publishing. Read checks run in sequence beside discovery,
  // so together they hold at most twice the descriptors of either one. An
  // edited read is still reported before a discovery change, as checking in
  // sequence would.
  const checks = await Promise.allSettled([
    verifyReads(reads).then(() => verifyFailedReads(failedReads)),
    verifyInventory(context, inventory, environment, () => undefined),
  ]);
  const changed: unknown = checks.find(
    (check): check is PromiseRejectedResult => check.status === "rejected",
  )?.reason;
  const lookup = (reference: string): PromptDependency | undefined => {
    const entry = captured.get(reference);
    if (entry === undefined) {
      return undefined;
    }
    if ("error" in entry) {
      // The capture is reused until it is replaced, so trying again cannot help.
      throw entry.error instanceof SnippetChangedError
        ? new SettingsError(
            `A prompt snippet kept changing while loading. ${retryAdvice}`,
          )
        : entry.error;
    }
    return entry.source;
  };
  return {
    expand: (text, consumer, skipInclude) =>
      expandWithReader(
        text,
        (reference) => Promise.resolve(lookup(reference)),
        consumer,
        skipInclude,
      ),
    expandLoaded: (text, consumer, skipInclude, submitted) =>
      expandWithLoadedReader(text, lookup, consumer, skipInclude, submitted),
    identity: [
      inventory.directories,
      [...captured].map(([reference, entry]) =>
        "source" in entry
          ? [reference, entry.source.path, entry.source.text]
          : [reference, errorMessage(entry.error)],
      ),
    ],
    changed,
  };
}

/**
 * Reads every winning snippet into memory, including files first used by
 * later skills. `retryAdvice` is the sentence that tells the user when an
 * unsettled file is read again.
 */
export async function captureSnippets(
  context: DiscoveryContext,
  environment: NodeJS.ProcessEnv,
  retryAdvice: string,
): Promise<CapturedSnippets> {
  for (let attempt = 1; ; attempt++) {
    const warnings: string[] = [];
    const attempted = await captureOnce(
      context,
      environment,
      retryAdvice,
      (warning) => warnings.push(warning),
    );
    if (attempted.changed !== undefined) {
      if (attempt < CAPTURE_ATTEMPTS) {
        continue;
      }
      // The verification advice targets library callers; here, the capture is read again later.
      const reason = errorMessage(attempted.changed)
        .replace(/ Retry composition\.$/, "")
        .replace(" Try again.", "");
      warnings.push(
        `Prompt files could not be confirmed unchanged after ${CAPTURE_ATTEMPTS} reads, so the latest reads are used. ${retryAdvice} ${reason}`,
      );
    }
    return {
      expand: attempted.expand,
      expandLoaded: attempted.expandLoaded,
      warnings,
      digest: () =>
        createHash("sha256")
          .update(JSON.stringify([attempted.identity, warnings]))
          .digest("hex"),
    };
  }
}

/**
 * The environment with the host's config locations made absolute, so a later
 * change of working directory cannot move them. The source is injectable for
 * isolated tests.
 */
export function discoveryEnvironment(
  host: Host,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const environment = { ...source };
  environment.XDG_CONFIG_HOME = configHome(host, environment);
  environment[host.env.testHome] = resolve(hostHome(host, environment));
  const custom = environment[host.env.configDirectory];
  if (custom !== undefined && custom !== "") {
    environment[host.env.configDirectory] = resolve(custom);
  }
  return environment;
}
