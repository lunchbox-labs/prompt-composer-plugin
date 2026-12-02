import type { Stats } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { mapBounded } from "./bounded.ts";
import { SettingsError } from "./errors.ts";
import type { Host } from "./host.ts";

export interface DiscoveryContext {
  directory: string;
  /** Where the project walk stops, for hosts that search up to the worktree. */
  worktree: string;
  /** The host whose config directories hold the prompts. */
  host: Host;
}
export interface DiscoveredPrompt {
  path: string;
  root: string;
  relativePath: string;
}
export interface PromptInventory {
  directories: string[];
  /**
   * Winning prompts by relative path. A `.md` or `.txt` name that is not a
   * regular file is kept when no root has a regular file at that path, so
   * reading it fails as invalid instead of being treated as absent.
   */
  files: Map<string, DiscoveredPrompt>;
}
type Lookup =
  { metadata: Stats } | { brokenSymlink: true } | { error: unknown };
/** Receives a warning for each entry that lenient discovery leaves out. */
export type SkippedEntry = (warning: string) => void;

/**
 * An entry lenient discovery can leave out. Without a reason it is left out
 * silently, because the result matches what is on disk.
 */
class SkippableEntryError extends SettingsError {
  readonly skipReason: string | undefined;
  constructor(message: string, skipReason?: string) {
    super(message);
    this.skipReason = skipReason;
  }
}
class EntryLimitError extends SettingsError {}

const MAX_ENTRIES = 4096;
// Bounds how many child lookups run at once and how many run ahead of an
// earlier sibling's failure. Under Bun each realpath briefly holds an O_PATH
// descriptor, so in the plugin host this also bounds discovery's descriptors.
const LOOKUP_BATCH = 16;

function hasCode(error: unknown, ...codes: string[]): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

function unresolvable(error: unknown): boolean {
  return hasCode(error, "ENOENT", "ELOOP", "ENOTDIR");
}

function promptName(name: string): boolean {
  return [".md", ".txt"].includes(extname(name).toLowerCase());
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

/** Whether the path is a directory, or a link that leads to one. */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (unresolvable(error)) {
      return false;
    }
    throw error;
  }
}

/** The path with links resolved, or as given when it cannot be resolved. */
async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

function contained(root: string, path: string): boolean {
  const local = relative(root, path);
  return local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

export function projectDiscoveryEnabled(
  host: Host,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const decisive = host.env.disableProjectConfig
    .map((name) => environment[name])
    .find((value) => value !== undefined);
  return !["true", "1"].includes(decisive?.toLowerCase() ?? "");
}

/** The host's home directory, as its config paths use it. */
export function hostHome(
  host: Host,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const home = environment[host.env.testHome] ?? homedir();
  return host.trimsHome ? home.trim() : home;
}

/**
 * The directory holding the host's global config directory: XDG_CONFIG_HOME,
 * after line breaks are removed when the host profile says so, or else
 * ~/.config. The profile says whether a relative value counts.
 */
export function configHome(
  host: Host,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const value = environment.XDG_CONFIG_HOME;
  const xdg = host.stripsConfigHomeLineBreaks
    ? value?.replace(/[\r\n]+/g, "")
    : value;
  if (xdg !== undefined && isAbsolute(xdg)) {
    return xdg;
  }
  return xdg !== undefined && xdg !== "" && host.relativeConfigHome === "used"
    ? resolve(xdg)
    : join(homedir(), ".config");
}

function customConfigDirectory(
  host: Host,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  const custom = environment[host.env.configDirectory];
  return custom === undefined || custom === "" ? undefined : resolve(custom);
}

/** The host's managed configuration directory on this platform, if it reads one. */
export function systemDirectory(
  host: Host,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const system = host.systemDirectory;
  if (system === undefined) {
    return undefined;
  }
  if (platform === "darwin") {
    return system.darwin;
  }
  if (platform === "win32") {
    // Windows variable names ignore case, but a copied environment does not.
    const programData = Object.entries(environment).find(
      ([name]) => name.toLowerCase() === "programdata",
    )?.[1];
    return win32.join(
      programData === undefined || programData === ""
        ? "C:\\ProgramData"
        : programData,
      system.windows,
    );
  }
  return system.linux;
}

/**
 * The directories the host reads configuration from, lowest priority first;
 * a later directory's prompts replace an earlier one's. Environment and
 * platform are injectable for isolated tests.
 */
export async function discoveryDirectories(
  context: DiscoveryContext,
  environment: NodeJS.ProcessEnv = process.env,
  pathExists?: (path: string) => Promise<boolean>,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const { host } = context;
  const projectExists =
    pathExists ??
    (host.projectDirectoryKind === "directory" ? isDirectory : exists);
  const homeExists = pathExists ?? exists;
  const custom = customConfigDirectory(host, environment);
  const global =
    host.customConfigDirectory === "replaces-global" && custom !== undefined
      ? custom
      : join(configHome(host, environment), host.globalDirectory);
  const home = hostHome(host, environment);
  const system = systemDirectory(host, environment, platform);
  // What the host never reads as a project directory, with links resolved.
  const excludes = host.projectLookupExcludes;
  const configRoots =
    excludes === undefined
      ? []
      : await Promise.all(
          [...(system === undefined ? [] : [system]), global].map(canonical),
        );
  const excluded =
    excludes === undefined
      ? []
      : [
          ...configRoots,
          ...(await Promise.all(
            excludes.homeDirectories.map((name) => canonical(join(home, name))),
          )),
        ];
  const ancestors: string[] = [];
  let limited = false;
  if (
    projectDiscoveryEnabled(host, environment) &&
    !(
      excludes !== undefined &&
      configRoots.includes(await canonical(context.directory))
    )
  ) {
    const stop =
      host.projectSearch === "filesystem-root" || context.worktree === "/"
        ? undefined
        : resolve(context.worktree);
    for (
      let current = resolve(context.directory), count = 0;
      ;
      current = dirname(current), count++
    ) {
      if (count >= 256) {
        limited = true;
        break;
      }
      ancestors.push(
        ...host.projectDirectories.map((name) => join(current, name)),
      );
      if (current === stop || dirname(current) === current) {
        break;
      }
    }
  }
  const homes = host.homeDirectories.map((name) => join(home, name));
  // The existence checks are independent. Run them together; the earliest
  // failure in path order is reported, as checking in sequence would.
  const present = await mapBounded(
    [
      ...ancestors.map((path) => ({ path, exists: projectExists })),
      ...(limited ? [] : homes.map((path) => ({ path, exists: homeExists }))),
    ],
    ({ path, exists }) => exists(path),
  );
  if (limited) {
    throw new SettingsError(
      "Prompt discovery exceeds the ancestor-directory limit.",
    );
  }
  const found = ancestors.filter((_, index) => present[index]);
  const projects =
    excluded.length === 0
      ? found
      : (
          await mapBounded(found, async (path) =>
            excluded.includes(await canonical(path)) ? undefined : path,
          )
        ).filter((path) => path !== undefined);
  const directories = [
    global,
    // The walk lists the nearest directory first.
    ...(host.projectPrecedence === "nearest"
      ? projects.toReversed()
      : projects),
  ];
  directories.push(
    ...homes.filter((_, index) => present[ancestors.length + index]),
  );
  if (host.customConfigDirectory === "additional" && custom !== undefined) {
    directories.push(custom);
  }
  if (system !== undefined) {
    directories.push(system);
  }
  // A directory reached twice keeps its first, lower place.
  return [...new Set(directories)];
}

function skipWarning(error: unknown, path: string): string | undefined {
  if (error instanceof SkippableEntryError) {
    return error.skipReason === undefined
      ? undefined
      : `Ignored ${path}: ${error.skipReason}.`;
  }
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? ` (${error.code})`
      : "";
  return `Ignored ${path}: it could not be read${code}.`;
}

/**
 * Without `skip`, any unusable entry rejects discovery. With it, discovery
 * leaves the entry out, reports why through `skip` when the user can act on
 * it, and stops at the entry limit with what it found. Entries that escape or
 * hide behind their prompts directory are never inspected either way.
 */
export async function discoverPrompts(
  context: DiscoveryContext,
  environment: NodeJS.ProcessEnv = process.env,
  skip?: SkippedEntry,
): Promise<PromptInventory> {
  const directories = await discoveryDirectories(context, environment);
  const files = new Map<string, DiscoveredPrompt>();
  const invalid = new Map<string, DiscoveredPrompt>();
  let entries = 0;
  const leaveOut = (error: unknown, path: string): void => {
    if (skip === undefined || error instanceof EntryLimitError) {
      throw error;
    }
    const warning = skipWarning(error, path);
    if (warning !== undefined) {
      skip(warning);
    }
  };
  async function discoverRoot(directory: string): Promise<void> {
    const root = join(directory, "prompts");
    let present: boolean;
    try {
      present = await exists(root);
    } catch (error) {
      leaveOut(error, root);
      return;
    }
    if (!present) {
      return;
    }
    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(root);
    } catch (error) {
      // A dangling or looping prompts link provides no prompts, like an absent one.
      if (unresolvable(error)) {
        return;
      }
      leaveOut(error, root);
      return;
    }
    async function resolveChild(child: string): Promise<string | undefined> {
      try {
        return await realpath(child);
      } catch (error) {
        if (!unresolvable(error)) {
          throw error;
        }
        let entry: Stats;
        try {
          entry = await lstat(child);
        } catch (missing) {
          if (hasCode(missing, "ENOENT")) {
            throw new SkippableEntryError(
              `Prompt discovery changed: ${child}. Retry composition.`,
            );
          }
          throw missing;
        }
        if (entry.isSymbolicLink()) {
          return undefined;
        }
        throw error;
      }
    }
    // Resolve and check a child before stat so rejected targets are never inspected.
    async function lookup(child: string): Promise<Lookup> {
      try {
        const target = await resolveChild(child);
        if (target === undefined) {
          return { brokenSymlink: true };
        }
        if (!contained(canonicalRoot, target)) {
          throw new SkippableEntryError(
            `A discovered prompt escapes its prompts directory: ${child}.`,
            "it links outside its prompts directory",
          );
        }
        const local = relative(canonicalRoot, target).split(sep);
        if (local.some((part) => part.startsWith("."))) {
          throw new SkippableEntryError(
            "A discovered prompt resolves to a hidden path.",
            "it resolves to a hidden path",
          );
        }
        return { metadata: await stat(target) };
      } catch (error) {
        return { error };
      }
    }
    async function scan(path: string, parents: Set<string>): Promise<void> {
      const canonical = await realpath(path);
      if (!contained(canonicalRoot, canonical)) {
        throw new SkippableEntryError(
          `A discovered prompt escapes its prompts directory: ${path}.`,
          "it links outside its prompts directory",
        );
      }
      if (parents.has(canonical) || parents.size >= 32) {
        throw new SkippableEntryError(
          `Prompt directory cycle or depth limit at ${path}.`,
          parents.has(canonical)
            ? undefined
            : "it exceeds the directory nesting limit",
        );
      }
      const info = await stat(canonical);
      if (!info.isDirectory()) {
        // A child was a directory when looked up, so for a child this means
        // the tree changed during discovery rather than a configuration error.
        throw new SkippableEntryError(
          parents.size === 0
            ? `Prompt discovery expects a directory: ${path}.`
            : `Prompt discovery changed: ${path}. Retry composition.`,
        );
      }
      const names = (await readdir(path))
        .filter((name) => !name.startsWith("."))
        .sort((a, b) => a.localeCompare(b));
      for (let start = 0; start < names.length; start += LOOKUP_BATCH) {
        const batch = names.slice(start, start + LOOKUP_BATCH);
        // Settle a batch of lookups, then apply it in sorted order so the
        // inventory and the first reported error match a sequential walk.
        // No lookup starts for entries the count already places past the
        // limit. Walking an earlier subdirectory can use up the rest, so up to
        // LOOKUP_BATCH - 1 later siblings per directory still being walked may
        // be looked up past it; counting fails before their results are used.
        const lookups = await Promise.all(
          batch
            .slice(0, MAX_ENTRIES - entries)
            .map((name) => lookup(join(path, name))),
        );
        for (const [index, name] of batch.entries()) {
          if (++entries > MAX_ENTRIES) {
            throw new EntryLimitError(
              `Prompt discovery exceeds ${MAX_ENTRIES} entries.`,
            );
          }
          const result = lookups[index];
          const child = join(path, name);
          if ("error" in result) {
            leaveOut(result.error, child);
            continue;
          }
          const metadata = "metadata" in result ? result.metadata : undefined;
          // A broken symlink with a prompt name fails only when an include
          // uses it, like other present names that are not regular files.
          if (promptName(name)) {
            const reference = relative(root, child).split(sep).join("/");
            (metadata?.isFile() === true ? files : invalid).set(reference, {
              path: child,
              root,
              relativePath: reference,
            });
          }
          if (metadata?.isDirectory() === true) {
            try {
              await scan(child, new Set([...parents, canonical]));
            } catch (error) {
              leaveOut(error, child);
            }
          }
        }
      }
    }
    try {
      await scan(root, new Set());
    } catch (error) {
      leaveOut(error, root);
    }
  }
  try {
    for (const directory of directories) {
      await discoverRoot(directory);
    }
  } catch (error) {
    if (skip === undefined || !(error instanceof EntryLimitError)) {
      throw error;
    }
    skip(
      `The prompts directories have more than ${MAX_ENTRIES} entries; later entries were ignored.`,
    );
  }
  for (const [name, prompt] of invalid) {
    if (!files.has(name)) {
      files.set(name, prompt);
    }
  }
  return { directories, files };
}
