import type { TuiPluginApi } from "@kilocode/plugin/tui";
import { createTextViewer as createSurfaceViewer } from "../text-viewer.ts";

/** The text viewer on the generation-1 TUI API. */
export async function createTextViewer(api: TuiPluginApi) {
  const view = await createSurfaceViewer({
    // Read for each view, as the host's own views read them.
    get renderer() {
      return api.renderer;
    },
    colors: () => {
      const theme = api.theme.current;
      return {
        text: theme.text,
        muted: theme.textMuted,
        scrollTrack: theme.backgroundElement,
        scrollThumb: theme.border,
      };
    },
    get signal() {
      return api.lifecycle.signal;
    },
    bindKeys: (scroll, keys) =>
      api.keymap.registerLayer({
        target: scroll,
        targetMode: "focus",
        bindings: keys.map(({ key, run }) => ({ key, cmd: run })),
      }),
  });
  return (props: {
    title: string;
    text: string;
  }): ReturnType<TuiPluginApi["ui"]["DialogAlert"]> =>
    // OpenTUI accepts Renderable children; Solid's shared JSX type still names DOM nodes.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- OpenTUI's reconciler inserts Renderable instances directly.
    view(props) as unknown as ReturnType<TuiPluginApi["ui"]["DialogAlert"]>;
}
