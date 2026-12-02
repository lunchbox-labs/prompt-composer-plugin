/**
 * What differs between the hosts that load Prompt Composer: where each one
 * reads its configuration and how it names itself. Which plugin API a host
 * speaks is not part of the profile; the host package picks the adapter for
 * its API generation (`v1` or `v2`) and passes it this data.
 */
export interface Host {
  /** Product name used in messages, such as "Restart OpenCode". */
  readonly name: string;
  /** Directory under XDG_CONFIG_HOME (or ~/.config) holding global config. */
  readonly globalDirectory: string;
  /** Config directories the host reads in each project ancestor, in load order. */
  readonly projectDirectories: readonly string[];
  /**
   * How far above the session directory the host looks for project config
   * directories: up to the worktree, or up to the filesystem root.
   */
  readonly projectSearch: "worktree" | "filesystem-root";
  /**
   * Which project config directory wins when two hold the same file: the one
   * nearest the session directory, or the outermost one.
   */
  readonly projectPrecedence: "nearest" | "outermost";
  /**
   * What the host accepts as a project config directory: anything with that
   * name, or only a directory (or a link to one).
   */
  readonly projectDirectoryKind: "any" | "directory";
  /**
   * Set when the host keeps its global directories out of the project
   * lookup. It then reads no project directory when the session directory
   * is its global or managed config directory, and skips a project directory
   * that resolves to one of those or to one of these directories under the
   * home directory.
   */
  readonly projectLookupExcludes?: {
    readonly homeDirectories: readonly string[];
  };
  /** Config directories the host reads under the home directory, in load order. */
  readonly homeDirectories: readonly string[];
  /**
   * The managed configuration directory the host reads above everything
   * else, by platform, if it has one.
   */
  readonly systemDirectory?: {
    readonly darwin: string;
    readonly linux: string;
    /** Directory name under %ProgramData%. */
    readonly windows: string;
  };
  /** Environment variables the host reads for its config locations. */
  readonly env: {
    /**
     * Set to "true" or "1" to skip project config directories. The first
     * variable that is set decides, whatever its value.
     */
    readonly disableProjectConfig: readonly string[];
    /** A custom config directory; `customConfigDirectory` says how it is used. */
    readonly configDirectory: string;
    /** Replaces the home directory, as the host's own tests do. */
    readonly testHome: string;
  };
  /**
   * Whether the custom config directory is read in addition to the global
   * one, after every other directory, or replaces the global one.
   */
  readonly customConfigDirectory: "additional" | "replaces-global";
  /** Whether the host trims surrounding whitespace from its home directory. */
  readonly trimsHome: boolean;
  /**
   * Whether a relative XDG_CONFIG_HOME is used, against the working
   * directory, or ignored like an unset one.
   */
  readonly relativeConfigHome: "used" | "ignored";
  /** Whether line breaks are removed from XDG_CONFIG_HOME before it is used. */
  readonly stripsConfigHomeLineBreaks: boolean;
  /**
   * The skill metadata `dir` of the host's built-in skills, which it frames
   * without a base directory or file list, if it has any.
   */
  readonly builtinSkillDirectory?: string;
}

/** Mirrors OpenCode 2.4.3. */
export const opencode: Host = Object.freeze({
  name: "OpenCode",
  globalDirectory: "opencode",
  projectDirectories: Object.freeze([".opencode"]),
  projectSearch: "filesystem-root",
  projectPrecedence: "nearest",
  projectDirectoryKind: "directory",
  projectLookupExcludes: Object.freeze({
    homeDirectories: Object.freeze([".claude", ".agents"]),
  }),
  // OpenCode 2 has no separate home lookup; ~/.opencode is read as a project
  // ancestor when the session directory is under the home directory.
  homeDirectories: Object.freeze([]),
  systemDirectory: Object.freeze({
    darwin: "/Library/Application Support/opencode",
    linux: "/etc/opencode",
    windows: "opencode",
  }),
  env: Object.freeze({
    disableProjectConfig: Object.freeze([
      "OPENCODE_CONFIG_PROJECT_DISABLE",
      "OPENCODE_DISABLE_PROJECT_CONFIG",
    ]),
    configDirectory: "OPENCODE_CONFIG_DIR",
    testHome: "OPENCODE_TEST_HOME",
  }),
  customConfigDirectory: "replaces-global",
  trimsHome: false,
  relativeConfigHome: "used",
  stripsConfigHomeLineBreaks: false,
});

/**
 * Mirrors Kilo CLI 7.8.27, with one deliberate exception kept from the Kilo
 * port: line breaks are removed from XDG_CONFIG_HOME.
 */
export const kilo: Host = Object.freeze({
  name: "Kilo",
  globalDirectory: "kilo",
  projectDirectories: Object.freeze([".kilocode", ".kilo"]),
  projectSearch: "worktree",
  projectPrecedence: "outermost",
  projectDirectoryKind: "any",
  homeDirectories: Object.freeze([".kilocode", ".kilo"]),
  env: Object.freeze({
    disableProjectConfig: Object.freeze(["KILO_DISABLE_PROJECT_CONFIG"]),
    configDirectory: "KILO_CONFIG_DIR",
    testHome: "KILO_TEST_HOME",
  }),
  customConfigDirectory: "additional",
  trimsHome: true,
  relativeConfigHome: "ignored",
  // The exception: Kilo 7.8.27 itself uses the value as given, but a line
  // break pasted into the variable never names a real directory.
  stripsConfigHomeLineBreaks: true,
  builtinSkillDirectory: "builtin",
});
