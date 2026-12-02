import type { Plugin } from "@opencode/plugin/tui";
import type { ScrollBoxRenderable } from "@opentui/core";
import { errorMessage } from "../errors.ts";
import type { Host } from "../host.ts";
import { previewParts } from "../preview.ts";
import { type ViewerKey, createTextViewer } from "../text-viewer.ts";
import {
  ESCAPE_HINT,
  type PublishedNotice,
  type Status,
  promptComposerRpc,
  publishedNotices,
  publishedStatus,
} from "./rpc.ts";

type Context = Plugin.Context;
type DialogElement = ReturnType<Parameters<Context["ui"]["dialog"]["show"]>[0]>;
type SelectOptions = Parameters<Context["ui"]["dialog"]["select"]>[0];

/** The input mode the host is in while any dialog is open. */
const MODAL_MODE = "modal";
const PAGING_KEYS = ["pageup", "pagedown", "home", "end"];
const hiddenToggle = "\u0000hidden";
const placeholder = "\u0000placeholder";
const MAX_TOAST_LENGTH = 600;
/** Long enough to read a problem; the host's own default suits one line. */
export const NOTICE_DURATION_MS = 15_000;
/** How many notices one toast holds while they arrive faster than they expire. */
const MAX_TOAST_NOTICES = 3;

export interface TuiOptions {
  /** Injectable clock, in milliseconds, for tests. */
  now?: () => number;
}

interface Entry {
  title: string;
  value: string;
  text: string;
  hidden: boolean;
}

/**
 * How a menu or view ended: with a choice, with Escape (`back`), or because
 * something else took the dialog or the viewer was opened again (`left`).
 */
type Outcome = { value: string } | "back" | "left";

const nextTurn = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

const SEPARATOR = "\n\n";
const PROBLEMS_POINTER = "/view-prompts lists every problem under Problems.";

/**
 * The text of one toast for the notices it holds. Together they take no more
 * room than one notice may; what was cut is listed in the viewer.
 */
function toastText(messages: readonly string[]): string {
  const whole = messages.join(SEPARATOR);
  if (whole.length <= MAX_TOAST_LENGTH) {
    return whole;
  }
  let room =
    MAX_TOAST_LENGTH -
    PROBLEMS_POINTER.length -
    SEPARATOR.length * messages.length;
  // The shortest first, so room a short notice leaves goes to the longer ones.
  const order = messages
    .map((message, index) => ({ message, index }))
    .sort((left, right) => left.message.length - right.message.length);
  const cut: string[] = [];
  for (const [position, { message, index }] of order.entries()) {
    const share = Math.floor(room / (order.length - position));
    cut[index] =
      message.length > share ? `${message.slice(0, share - 1)}…` : message;
    room -= cut[index].length;
  }
  return [...cut, PROBLEMS_POINTER].join(SEPARATOR);
}

const listed = (problems: readonly string[]): string =>
  problems.map((problem) => `- ${problem}`).join("\n\n");

/** What the Problems entry of the viewer shows. */
function problemsText(status: Status): string {
  const sections = [
    status.problems.length === 0
      ? "No current problems."
      : `Current problems\n\n${listed(status.problems)}`,
  ];
  if (status.prompt !== undefined) {
    sections.push(
      `The last submitted prompt (${new Date(status.prompt.at).toLocaleString()}). ${ESCAPE_HINT}\n\n${listed(status.prompt.problems)}`,
    );
  }
  return sections.join("\n\n");
}

async function startTui(
  host: Host,
  context: Context,
  options: TuiOptions,
): Promise<Plugin.Cleanup> {
  const now = options.now ?? Date.now;
  const stopping = new AbortController();
  const { dialog, toast } = context.ui;
  const rpc = context.client.rpc(promptComposerRpc);
  const here = () => context.location ?? context.data.location.default();
  const [preferences, setPreferences] = context.storage.store("view-prompts", {
    initial: { showHidden: false },
  });
  const [notices, setNotices] = context.storage.memory("notices", {
    initial: { shown: [] as string[] },
  });

  // The host shows one toast at a time and a new one takes its place, so a
  // notice that arrives while another is still up is shown together with it.
  let showing: { until: number; notices: PublishedNotice[] } | undefined;
  const show = (notice: PublishedNotice) => {
    setNotices((draft) => {
      draft.shown.push(notice.message);
    });
    const standing =
      showing !== undefined && now() < showing.until
        ? showing.notices.filter(
            (earlier) => earlier.message !== notice.message,
          )
        : [];
    const current = [...standing, notice].slice(-MAX_TOAST_NOTICES);
    showing = { until: now() + NOTICE_DURATION_MS, notices: current };
    toast.show({
      title: "Prompt Composer",
      message: toastText(current.map(({ message }) => message)),
      variant: current.some(({ variant }) => variant === "error")
        ? "error"
        : "warning",
      duration: NOTICE_DURATION_MS,
    });
  };
  /**
   * Asks the server part to read prompt files again and shows what it
   * reports, once per TUI. Rejects when the server part does not answer.
   */
  const refresh = async (): Promise<Status> => {
    const status = publishedStatus(
      await rpc.status({}, { location: { directory: here().directory } }),
    );
    for (const notice of status.notices) {
      if (!notices.shown.includes(notice.message)) {
        show(notice);
      }
    }
    return status;
  };
  const stopNotices = rpc.events.on("notice", (event) => {
    // Events arrive from every location the server has open.
    if (event.location.directory !== here().directory) {
      return;
    }
    for (const notice of publishedNotices(event.data)) {
      show(notice);
    }
  });
  // A TUI that starts or reconnects later missed what was sent before.
  const stopReconnects = context.data.on("server.connected", () => {
    refresh().catch(() => undefined);
  });
  refresh().catch(() => undefined);

  let paging:
    { scroll: ScrollBoxRenderable; keys: readonly ViewerKey[] } | undefined;
  // One layer for every view: a layer lasts until the plugin unloads. It has
  // no target, which the host would resolve once, before any view exists;
  // the mode limits it to dialogs, and a key passes on while no view is open.
  context.keymap.layer(() => ({
    mode: MODAL_MODE,
    commands: PAGING_KEYS.map((key) => ({
      bind: key,
      run: () => {
        // A view that is gone no longer takes keys, whoever removed it.
        const bound =
          paging === undefined || paging.scroll.isDestroyed
            ? undefined
            : paging.keys.find((entry) => entry.key === key);
        if (bound === undefined) {
          return false;
        }
        bound.run();
        return undefined;
      },
    })),
  }));
  const viewer = await createTextViewer({
    renderer: context.renderer,
    colors: () => {
      const theme = context.theme.surface("dialog");
      return {
        text: theme.text.base,
        muted: theme.text.muted,
        scrollTrack: theme.background.raised.base,
        scrollThumb: theme.scrollbar.base,
      };
    },
    signal: stopping.signal,
    bindKeys: (scroll, keys) => {
      const bound = { scroll, keys };
      paging = bound;
      return () => {
        if (paging === bound) {
          paging = undefined;
        }
      };
    },
  });

  let opened = 0;
  const open = async (): Promise<void> => {
    const run = ++opened;
    const current = () => run === opened && !stopping.signal.aborted;
    const location = here();
    let loading = true;
    // Dismissing the loading dialog cancels the viewer.
    dialog
      .alert({
        title: "Loading prompts",
        message: "Reading loaded agent prompts and skills…",
      })
      .then(() => {
        if (loading && run === opened) {
          opened++;
        }
      })
      .catch(() => undefined);

    /** Whether the dialog that just closed was closed by the user rather than replaced. */
    const closedByUser = async (): Promise<boolean> => {
      // The host enters the modal mode for a replacing dialog a turn later.
      // It gives no reason for a close, so a dialog the host itself cleared
      // looks like Escape and also returns to the parent menu.
      await nextTurn();
      return current() && context.keymap.mode.current() !== MODAL_MODE;
    };
    const choose = async (options: SelectOptions): Promise<Outcome> => {
      if (!current()) {
        return "left";
      }
      loading = false;
      const value: unknown = await dialog.select(options);
      if (typeof value === "string") {
        return current() ? { value } : "left";
      }
      return (await closedByUser()) ? "back" : "left";
    };
    /** Resolves true when the viewer must stop instead of returning to the parent menu. */
    const read = async (title: string, text: string): Promise<boolean> => {
      if (!current()) {
        return true;
      }
      await new Promise<void>((resolve) => {
        dialog.show(
          () =>
            // OpenTUI accepts Renderable children; Solid's shared JSX type still names DOM nodes.
            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- OpenTUI's reconciler inserts Renderable instances directly.
            viewer({
              title,
              text: text === "" ? "(empty text)" : text,
            }) as unknown as DialogElement,
          resolve,
        );
        dialog.set({ size: "xlarge" });
      });
      return !(await closedByUser());
    };
    const preview = async (entry: Entry): Promise<boolean> => {
      const parts = previewParts(entry.text);
      if (parts.length === 1) {
        return read(entry.title, parts[0]);
      }
      // Only oversized text is split, keeping each rendered view bounded.
      let selected: string | undefined;
      for (;;) {
        const picked = await choose({
          title: `${entry.title} — parts`,
          current: selected,
          options: parts.map((_, index) => ({
            title: `Part ${index + 1} of ${parts.length}`,
            value: String(index),
          })),
        });
        if (typeof picked === "string") {
          return picked === "left";
        }
        selected = picked.value;
        const index = Number(picked.value);
        if (
          await read(
            `${entry.title} — part ${index + 1}/${parts.length}`,
            parts[index],
          )
        ) {
          return true;
        }
      }
    };
    const entries = async (
      title: string,
      all: readonly Entry[],
      empty: string,
      hasHidden: boolean,
    ): Promise<boolean> => {
      let selected: string | undefined;
      for (;;) {
        const visible = all.filter(
          (entry) => preferences.showHidden || !entry.hidden,
        );
        const picked = await choose({
          title,
          current: selected,
          options: [
            ...(visible.length > 0
              ? visible.map(({ title, value }) => ({ title, value }))
              : [{ title: empty, value: placeholder, disabled: true }]),
            ...(hasHidden
              ? [
                  {
                    title: preferences.showHidden
                      ? "Hide hidden agents"
                      : "Show hidden agents",
                    value: hiddenToggle,
                    category: "Visibility",
                  },
                ]
              : []),
          ],
        });
        if (typeof picked === "string") {
          return picked === "left";
        }
        if (picked.value === hiddenToggle) {
          await setPreferences((draft) => {
            draft.showHidden = !draft.showHidden;
          });
          continue;
        }
        const entry = visible.find((item) => item.value === picked.value);
        if (entry === undefined) {
          continue;
        }
        selected = entry.value;
        if (await preview(entry)) {
          return true;
        }
      }
    };

    let status: Status | undefined;
    try {
      status = await refresh();
    } catch {
      // The viewer says so below.
    }
    let agents: Entry[];
    let skills: Entry[];
    try {
      await Promise.all([
        context.data.location.agent.sync(location),
        context.data.location.skill.sync(location),
      ]);
      const loadedAgents = context.data.location.agent.list(location);
      const loadedSkills = context.data.location.skill.list(location);
      if (loadedAgents === undefined || loadedSkills === undefined) {
        throw new Error(`Could not read loaded prompts from ${host.name}.`);
      }
      agents = loadedAgents.map((agent) => {
        const fallback = agent.system === undefined || agent.system === "";
        const labels = [
          agent.hidden ? "hidden" : "",
          fallback ? "default prompt" : "",
        ].filter(Boolean);
        return {
          title: `Agent: ${agent.id}${labels.length > 0 ? ` (${labels.join(", ")})` : ""}`,
          value: `agent:${agent.id}`,
          text:
            agent.system === undefined || agent.system === ""
              ? `(no agent prompt — ${host.name}'s default prompt is used)`
              : agent.system,
          hidden: agent.hidden,
        };
      });
      skills = loadedSkills.map((skill) => ({
        title: `Skill: ${skill.name}`,
        value: `skill:${skill.id}`,
        text:
          skill.content === ""
            ? "(no skill text loaded — its body is read when the skill is used)"
            : skill.content,
        hidden: false,
      }));
    } catch (error) {
      const retry = await choose({
        title: "View prompts",
        options: [
          {
            title: "Retry viewing prompts",
            value: "retry",
            description: errorMessage(error),
          },
        ],
      });
      if (typeof retry !== "string") {
        await open();
      }
      return;
    }

    let section: string | undefined;
    for (;;) {
      const picked = await choose({
        title: "View prompts",
        current: section,
        options: [
          { title: "Agents", value: "agents" },
          { title: "Skills", value: "skills" },
          ...(status !== undefined
            ? [
                {
                  title: "Problems",
                  value: "problems",
                  description:
                    status.problems.length === 0 && status.prompt === undefined
                      ? "None"
                      : status.problems.length === 0
                        ? "In the last submitted prompt"
                        : `${status.problems.length} current`,
                },
              ]
            : [
                {
                  title: "Prompt Composer's server part did not answer",
                  value: placeholder,
                  description: `Prompts are shown as ${host.name} loaded them last.`,
                  disabled: true,
                },
              ]),
        ],
      });
      if (typeof picked === "string") {
        return;
      }
      section = picked.value;
      const stop =
        section === "problems" && status !== undefined
          ? await read("Prompt Composer problems", problemsText(status))
          : section === "agents"
            ? await entries(
                "Loaded agent prompts",
                agents,
                "No agent prompts to show",
                agents.some((agent) => agent.hidden),
              )
            : await entries("Loaded skills", skills, "No skills loaded", false);
      if (stop) {
        return;
      }
    }
  };

  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "prompt-composer.view-prompts",
        title: "View prompts",
        group: "Prompts",
        palette: true,
        slash: { name: "view-prompts" },
        run: () => {
          open().catch((error: unknown) => {
            toast.show({
              title: "Prompt Composer",
              message: `The prompt viewer stopped. ${errorMessage(error)}`,
              variant: "error",
              duration: NOTICE_DURATION_MS,
            });
          });
        },
      },
    ],
  }));

  return () => {
    stopping.abort();
    stopNotices();
    stopReconnects();
  };
}

/** The TUI plugin for one host on the generation-2 plugin API. */
export function createTui(
  host: Host,
  options: TuiOptions = {},
): Plugin.Definition {
  return {
    id: "prompt-composer",
    setup: (context) => startTui(host, context, options),
  };
}
