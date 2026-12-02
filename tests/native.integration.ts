import { nativeHost } from "./hosts.ts";

// Each plugin API generation has its own native flow.
await import(`./native-v${nativeHost().pluginApi}.ts`);
