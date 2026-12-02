import { EventEmitter } from "node:events";
import type { Plugin } from "@opencode/plugin/tui";
import { BoxRenderable, ScrollBoxRenderable } from "../opentui-runtime.ts";
import "../use-opentui-runtime.ts";

interface Option {
  title: string;
  value: string;
  description?: string;
  category?: string;
  disabled?: boolean;
}
type OpenDialog =
  | { kind: "alert"; title: string; message: string }
  | { kind: "select"; title: string; options: Option[]; current?: string }
  | { kind: "view"; element: BoxRenderable; size?: string };
interface Layer {
  mode?: string;
  target?: () => unknown;
  commands?: {
    id?: string;
    title?: string;
    bind?: string | false;
    palette?: true;
    slash?: { name: string };
    run: () => unknown;
  }[];
}
interface Notice {
  variant: string;
  message: string;
}
export interface FakeStatus {
  notices: Notice[];
  problems?: string[];
  prompt?: { at: number; problems: string[] };
}
export interface FakeAgent {
  id: string;
  system?: string;
  hidden?: boolean;
}
export interface FakeSkill {
  id: string;
  name: string;
  content: string;
}

export interface FakeTuiOptions {
  directory?: string;
  /** Durable storage left by an earlier TUI. */
  stored?: Map<string, object>;
}

/** The parts of an OpenCode 2 TUI that Prompt Composer's TUI plugin uses. */
export function fakeTui(options: FakeTuiOptions = {}) {
  const directory = options.directory ?? "/work/project";
  const stored = options.stored ?? new Map<string, object>();
  const memory = new Map<string, object>();
  const toasts: {
    title?: string;
    message: string;
    variant?: string;
    duration?: number;
  }[] = [];
  const layers: (() => Layer)[] = [];

  const connected = new Set<() => void>();
  const noticeHandlers = new Set<
    (event: { location: { directory: string }; data: unknown }) => void
  >();
  let open: { dialog: OpenDialog; close: (value?: string) => void } | undefined;
  let mode = "base";

  const present = (dialog: OpenDialog, close: (value?: string) => void) => {
    const replaced = open;
    open = {
      dialog,
      close: (value) => {
        if (open?.dialog === dialog) {
          open = undefined;
          mode = "base";
        }
        if (dialog.kind === "view") {
          dialog.element.destroyRecursively();
        }
        close(value);
      },
    };
    // As in the host, the replaced dialog closes before the new one's mode is set.
    mode = "base";
    replaced?.close();
    queueMicrotask(() => {
      if (open?.dialog === dialog) {
        mode = "modal";
      }
    });
  };

  const state = {
    agents: [] as FakeAgent[],
    skills: [] as FakeSkill[],
    /** What the server part answers; a rejection when it is an Error. */
    status: { notices: [], problems: [] } as FakeStatus | Error,
    statusCalls: [] as unknown[],
    syncFailure: undefined as Error | undefined,
    /** Makes the client hold no list after a sync, as before its first load. */
    unloaded: false,
    syncs: 0,
  };
  let holdSync: Promise<void> | undefined;

  const context = {
    options: {},
    location: { directory },
    renderer: Object.assign(new EventEmitter(), { height: 40 }),
    theme: {
      surface: () => ({
        text: { base: "#ffffff", muted: "#888888" },
        background: { raised: { base: "#222222" } },
        scrollbar: { base: "#444444" },
      }),
    },
    client: {
      rpc: () => ({
        status: (input: unknown, request: unknown) => {
          state.statusCalls.push({ input, request });
          return state.status instanceof Error
            ? Promise.reject(state.status)
            : Promise.resolve(structuredClone(state.status));
        },
        events: {
          on: (
            _name: string,
            handler: (event: {
              location: { directory: string };
              data: unknown;
            }) => void,
          ) => {
            noticeHandlers.add(handler);
            return () => noticeHandlers.delete(handler);
          },
        },
      }),
    },
    data: {
      on: (_name: string, handler: () => void) => {
        connected.add(handler);
        return () => connected.delete(handler);
      },
      location: {
        default: () => ({ directory }),
        agent: {
          sync: async () => {
            state.syncs++;
            await holdSync;
            if (state.syncFailure !== undefined) {
              throw state.syncFailure;
            }
          },
          list: () =>
            state.unloaded
              ? undefined
              : state.agents.map((agent) => ({ hidden: false, ...agent })),
        },
        skill: {
          sync: () => Promise.resolve(),
          list: () => (state.unloaded ? undefined : state.skills),
        },
      },
    },
    storage: {
      store: <Value extends object>(
        key: string,
        { initial }: { initial: Value },
      ) => {
        const value = (stored.get(key) ?? structuredClone(initial)) as Value;
        stored.set(key, value);
        return [
          value,
          (mutation: (draft: Value) => void) => {
            mutation(value);
            return Promise.resolve();
          },
        ] as const;
      },
      memory: <Value extends object>(
        key: string,
        { initial }: { initial: Value },
      ) => {
        const value = (memory.get(key) ?? initial) as Value;
        memory.set(key, value);
        return [
          value,
          (mutation: (draft: Value) => void) => mutation(value),
        ] as const;
      },
    },
    keymap: {
      layer: (factory: () => Layer) => {
        // As in the host, a layer's target is resolved once, when the layer
        // is registered, and a target that resolves to nothing registers
        // nothing.
        const { target } = factory();
        if (target === undefined || target() !== undefined) {
          layers.push(factory);
        }
      },
      mode: { current: () => mode },
    },
    ui: {
      toast: {
        show: (toast: {
          title?: string;
          message: string;
          variant?: string;
          duration?: number;
        }) => toasts.push(toast),
      },
      dialog: {
        alert: ({ title, message }: { title: string; message: string }) =>
          new Promise<void>((resolve) => {
            present({ kind: "alert", title, message }, () => resolve());
          }),
        select: (select: {
          title: string;
          options: Option[];
          current?: string;
        }) =>
          new Promise<string | undefined>((resolve) => {
            present({ kind: "select", ...select }, resolve);
          }),
        show: (render: () => unknown, onClose?: () => void) => {
          const element = render();
          if (!(element instanceof BoxRenderable)) {
            throw new Error("The dialog content is not a renderable.");
          }
          present({ kind: "view", element }, () => onClose?.());
        },
        set: ({ size }: { size?: string }) => {
          if (open?.dialog.kind === "view") {
            open.dialog.size = size;
          }
        },
        clear: () => open?.close(),
      },
    },
  };

  const command = (id: string) => {
    for (const layer of layers) {
      const found = layer().commands?.find((entry) => entry.id === id);
      if (found !== undefined) {
        return { ...found, mode: layer().mode };
      }
    }
    throw new Error(`No command ${id} is registered.`);
  };
  const scrollOf = (element: BoxRenderable) => {
    const scroll = element
      .getChildren()
      .find((child) => child instanceof ScrollBoxRenderable);
    if (scroll === undefined) {
      throw new Error("The view has no scroll box.");
    }
    return scroll;
  };

  return {
    context: context as unknown as Plugin.Context,
    state,
    toasts,
    stored,
    command,
    get mode() {
      return mode;
    },
    /** The dialog on screen, as a user would describe it. */
    dialog() {
      const dialog = open?.dialog;
      if (dialog === undefined) {
        return undefined;
      }
      if (dialog.kind !== "view") {
        return dialog;
      }
      const [title, , footer] = dialog.element.getChildren();
      const body = scrollOf(dialog.element).getChildren()[0].getChildren()[0];
      return {
        kind: "view" as const,
        size: dialog.size,
        title: title.config.content,
        text: body.config.content,
        footer: footer.config.content,
      };
    },
    titles(): string[] {
      const dialog = open?.dialog;
      return dialog?.kind === "select"
        ? dialog.options.map((option) => option.title)
        : [];
    },
    /** Selects an option by its title; the host then closes the dialog. */
    pick(title: string) {
      const dialog = open?.dialog;
      const option =
        dialog?.kind === "select"
          ? dialog.options.find((entry) => entry.title === title)
          : undefined;
      if (option === undefined || option.disabled === true) {
        throw new Error(`No option "${title}" can be selected.`);
      }
      open?.close(option.value);
    },
    escape() {
      if (open === undefined) {
        throw new Error("No dialog is open.");
      }
      open.close();
    },
    /** Another plugin or the host shows its own dialog over the current one. */
    interrupt() {
      present({ kind: "alert", title: "Elsewhere", message: "" }, () => {});
    },
    /** Presses a key in the host's current input mode. */
    press(key: string): "unbound" | "handled" | "passed" {
      for (const factory of layers) {
        const layer = factory();
        if (layer.mode !== mode) {
          continue;
        }
        const bound = layer.commands?.find((entry) => entry.bind === key);
        if (bound !== undefined) {
          return bound.run() === false ? "passed" : "handled";
        }
      }
      return "unbound";
    },
    /** Removes the open view's scroll box, as a host that tears a dialog down. */
    destroyScroll() {
      const dialog = open?.dialog;
      if (dialog?.kind === "view") {
        scrollOf(dialog.element).destroyRecursively();
      }
    },
    scrolled() {
      const dialog = open?.dialog;
      return dialog?.kind === "view" ? scrollOf(dialog.element).scrolled : [];
    },
    notify(data: unknown, location: { directory: string }) {
      for (const handler of noticeHandlers) {
        handler({ location, data });
      }
    },
    reconnect() {
      for (const handler of connected) {
        handler();
      }
    },
    get listening() {
      return noticeHandlers.size + connected.size;
    },
    /** Holds the next loads of the client's lists until the returned function is called. */
    holdLoading() {
      let release = () => {};
      holdSync = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        holdSync = undefined;
        release();
      };
    },
  };
}
