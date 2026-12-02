import type {
  CliRenderer,
  ColorInput,
  Renderable,
  ScrollBoxRenderable,
} from "@opentui/core";

// The host dialog starts a quarter down the screen; its padding plus this view's
// title, footer, gaps and a bottom margin take the remaining rows.
const chromeRows = 7;

export interface ViewerKey {
  key: string;
  run: () => void;
}

/** What the viewer needs from a host's TUI, whichever plugin API supplies it. */
export interface ViewerSurface {
  renderer: CliRenderer;
  /** Read for each view, so a theme change applies to the next one. */
  colors: () => {
    text: ColorInput;
    muted: ColorInput;
    scrollTrack: ColorInput;
    scrollThumb: ColorInput;
  };
  /** Aborts when the plugin unloads. */
  signal: AbortSignal;
  /** Binds keys while the scroll box has focus and returns the unbind. */
  bindKeys: (
    scroll: ScrollBoxRenderable,
    keys: readonly ViewerKey[],
  ) => () => void;
}

/** Render read-only text in a keyboard-scrollable box inside the host's dialog frame. */
export async function createTextViewer(surface: ViewerSurface) {
  // The host supplies its shared runtime; importing this entrypoint stays Node-safe.
  const {
    BoxRenderable,
    RenderableEvents,
    ScrollBoxRenderable,
    TextAttributes,
    TextRenderable,
  } = await import("@opentui/core");

  return (props: { title: string; text: string }): Renderable => {
    const { renderer } = surface;
    const colors = surface.colors();
    const rows = () =>
      Math.max(
        1,
        renderer.height - Math.floor(renderer.height / 4) - chromeRows,
      );
    const view = new BoxRenderable(renderer, {
      flexDirection: "column",
      paddingX: 2,
      paddingBottom: 1,
      gap: 1,
    });
    view.add(
      new TextRenderable(renderer, {
        content: props.title,
        fg: colors.text,
        attributes: TextAttributes.BOLD,
        selectable: false,
      }),
    );
    const heightBeforeWrapMeasurement = props.text.split("\n").length;
    const scroll = new ScrollBoxRenderable(renderer, {
      height: Math.min(rows(), heightBeforeWrapMeasurement),
      flexShrink: 0,
      verticalScrollbarOptions: {
        paddingLeft: 1,
        trackOptions: {
          backgroundColor: colors.scrollTrack,
          foregroundColor: colors.scrollThumb,
        },
      },
    });
    const body = new BoxRenderable(renderer, {});
    // Short text keeps a compact dialog; long text scrolls within the terminal.
    const fit = () => {
      if (!scroll.isDestroyed) {
        scroll.height = Math.max(1, Math.min(rows(), body.height));
      }
    };
    body.onSizeChange = fit;
    body.add(
      new TextRenderable(renderer, {
        content: props.text,
        fg: colors.text,
        wrapMode: "word",
      }),
    );
    scroll.add(body);
    view.add(scroll);
    view.add(
      new TextRenderable(renderer, {
        content: "↑/↓ scroll · pgup/pgdn page · home/end · esc back",
        fg: colors.muted,
        selectable: false,
      }),
    );
    renderer.on("resize", fit);
    // The session's global paging keys close dialogs; a later layer on the
    // focused box takes precedence, as the host's own DialogSelect does.
    const unbind = surface.bindKeys(scroll, [
      { key: "pageup", run: () => scroll.scrollBy(-1 / 2, "viewport") },
      { key: "pagedown", run: () => scroll.scrollBy(1 / 2, "viewport") },
      { key: "home", run: () => scroll.scrollBy(-1, "content") },
      { key: "end", run: () => scroll.scrollBy(1, "content") },
    ]);
    // Match native DialogSelect: Escape first queues the host's previous-input focus.
    const focus = setTimeout(() => {
      if (!scroll.isDestroyed && !surface.signal.aborted) {
        scroll.focus();
      }
    }, 1);
    const dispose = () => view.destroyRecursively();
    surface.signal.addEventListener("abort", dispose, { once: true });
    view.on(RenderableEvents.DESTROYED, () => {
      clearTimeout(focus);
      renderer.off("resize", fit);
      unbind();
      surface.signal.removeEventListener("abort", dispose);
    });
    return view;
  };
}
