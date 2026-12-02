import { registerHooks } from "node:module";

// Core's menu and viewer import the host renderer, which needs a terminal. A
// packed host package bundles both into its dist/tui.js.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "@opentui/core" &&
      /\/(?:fixed-menu|text-viewer)\.(?:ts|js)$|\/dist\/tui\.js$/.test(
        context.parentURL ?? "",
      )
    ) {
      return {
        url: new URL("./opentui-runtime.ts", import.meta.url).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
