import type { Host } from "../src/host.ts";

/**
 * A test-only profile, not a supported host: project directories up to the
 * worktree with the outermost winning, a home directory, and a custom
 * directory read last, with one project directory name and no Kilo
 * exceptions. Discovery and generation-1 tests use it to cover those profile
 * options apart from Kilo's own names; v1/kilo.test.ts covers Kilo's profile.
 */
export const worktreeHost: Host = Object.freeze({
  name: "OpenCode",
  globalDirectory: "opencode",
  projectDirectories: Object.freeze([".opencode"]),
  projectSearch: "worktree",
  projectPrecedence: "outermost",
  projectDirectoryKind: "any",
  homeDirectories: Object.freeze([".opencode"]),
  env: Object.freeze({
    disableProjectConfig: Object.freeze(["OPENCODE_DISABLE_PROJECT_CONFIG"]),
    configDirectory: "OPENCODE_CONFIG_DIR",
    testHome: "OPENCODE_TEST_HOME",
  }),
  customConfigDirectory: "additional",
  trimsHome: false,
  relativeConfigHome: "ignored",
  stripsConfigHomeLineBreaks: false,
});
