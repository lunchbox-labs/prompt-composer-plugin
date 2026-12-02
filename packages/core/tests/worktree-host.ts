import type { Host } from "../src/host.ts";

/**
 * A profile with the layout OpenCode 1.19 had, which discovery and the
 * generation-1 adapter were first written against: project directories up to
 * the worktree with the outermost winning, a home directory, and a custom
 * directory read last. Kilo's own profile has the same layout under other
 * names; v1/kilo.test.ts covers it.
 */
export const worktreeHost: Host = Object.freeze({
  name: "OpenCode",
  globalDirectory: "opencode",
  projectDirectories: Object.freeze([".opencode"]),
  projectSearch: "worktree",
  projectPrecedence: "outermost",
  homeDirectories: Object.freeze([".opencode"]),
  env: Object.freeze({
    disableProjectConfig: Object.freeze(["OPENCODE_DISABLE_PROJECT_CONFIG"]),
    configDirectory: "OPENCODE_CONFIG_DIR",
    testHome: "OPENCODE_TEST_HOME",
  }),
  customConfigDirectory: "additional",
  trimsHome: false,
  stripsConfigHomeLineBreaks: false,
});
