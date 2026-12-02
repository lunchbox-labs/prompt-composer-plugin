import { resolve } from "node:path";
import type { Plugin } from "@opencode/plugin";
import {
  type IncompleteConsumer,
  type Notice,
  captureFailure,
  composeLoaded,
  ignoredOptionsNotice,
  incompleteNotice,
  warningsNotice,
} from "../composition.ts";
import { diagnosticName, errorMessage } from "../errors.ts";
import type { Host } from "../host.ts";
import { hasIncludeMarker } from "../include-core.ts";
import {
  type CapturedSnippets,
  type ExpandLoaded,
  captureSnippets,
  discoveryEnvironment,
} from "../snippets.ts";
import {
  type NoticeVariant,
  type PublishedNotice,
  promptComposerRpc,
} from "./rpc.ts";

type Context = Plugin.Context;
type Registration = Awaited<ReturnType<Context["agent"]["transform"]>>;

/** How many times a transform is moved behind later edits within one window before it is left where it is. */
export const PLACEMENT_ATTEMPTS = 3;
export const PLACEMENT_WINDOW_MS = 10_000;

export interface ServerOptions {
  /** Injectable for isolated tests. */
  environment?: NodeJS.ProcessEnv;
  /** Injectable clock, in milliseconds, for tests. */
  now?: () => number;
}

const RETRY_ADVICE =
  "Prompt files are read again when the next prompt is submitted.";
const PROMPT_CONSUMER = "the submitted prompt";

interface Entry {
  id: string;
  consumer: string;
  text: string | undefined;
}

/** What one run of a transform left in each entry, and what it could not expand. */
interface Pass {
  applied: Map<string, string>;
  incomplete: IncompleteConsumer[];
  failure?: string;
}

/**
 * One transformable domain. Its transform composes whatever earlier
 * transforms loaded, so it must run after the host's own config transforms,
 * which register after every plugin's `setup`.
 */
interface Domain {
  /** Names the domain's texts in messages, such as "agent prompts". */
  readonly label: string;
  pass: Pass;
  registration: Registration | undefined;
  /** When the transform was last moved, oldest first, within the current window. */
  moves: number[];
  /** Entries whose includes stay unexpanded because the transform is no longer moved. */
  unplaced: string[];
  readonly register: () => Promise<Registration>;
  readonly list: () => Promise<{ id: string; text: string }[]>;
  readonly reload: () => Promise<void>;
}

/** Never throws: a transform that throws disables the whole plugin. */
function composePass(
  entries: () => readonly Entry[],
  write: (id: string, text: string) => void,
  expand: ExpandLoaded | undefined,
): Pass {
  const pass: Pass = { applied: new Map(), incomplete: [] };
  try {
    for (const entry of entries()) {
      const native = entry.text ?? "";
      if (expand === undefined || native.trim() === "") {
        pass.applied.set(entry.id, native);
        continue;
      }
      const composed = composeLoaded(native, entry.consumer, expand);
      if (composed.problems.length > 0) {
        pass.incomplete.push({
          consumer: entry.consumer,
          problems: composed.problems,
        });
      }
      if (composed.text !== native) {
        write(entry.id, composed.text);
      }
      pass.applied.set(entry.id, composed.text);
    }
  } catch (error) {
    pass.failure = errorMessage(error);
  }
  return pass;
}

async function startComposer(
  host: Host,
  context: Context,
  options: ServerOptions,
): Promise<Plugin.Cleanup> {
  const now = options.now ?? Date.now;
  const stopping = new AbortController();
  const stopped = () => stopping.signal.aborted;
  const directory = resolve(context.location.directory);
  // The profile searches to the filesystem root, so the worktree is unused.
  const discovery = { directory, worktree: directory, host };
  const environment = discoveryEnvironment(host, options.environment);
  const optionsNotice = ignoredOptionsNotice(
    Object.keys(context.options).map(diagnosticName),
  );
  let snippets: CapturedSnippets | undefined;
  let captureProblem: string | undefined;
  let published: string | undefined;
  // Until setup has registered everything there is nothing to check or report.
  let ready = false;
  let emit: ((notice: PublishedNotice) => Promise<void>) | undefined;

  const agents: Domain = {
    label: "agent prompts",
    pass: { applied: new Map(), incomplete: [] },
    registration: undefined,
    moves: [],
    unplaced: [],
    register: () =>
      context.agent.transform((editor) => {
        agents.pass = composePass(
          () =>
            editor.list().map((agent) => ({
              id: agent.id,
              consumer: `agent ${diagnosticName(agent.id)}`,
              text: agent.system,
            })),
          (id, text) =>
            editor.update(id, (agent) => {
              agent.system = text;
            }),
          snippets?.expandLoaded,
        );
      }),
    list: async () =>
      (await context.agent.list()).data.map((agent) => ({
        id: agent.id,
        text: agent.system ?? "",
      })),
    reload: () => context.agent.reload(),
  };
  const skills: Domain = {
    label: "skills",
    pass: { applied: new Map(), incomplete: [] },
    registration: undefined,
    moves: [],
    unplaced: [],
    register: () =>
      context.skill.transform((editor) => {
        skills.pass = composePass(
          () =>
            editor.list().map((skill) => ({
              id: skill.id,
              consumer: `skill ${diagnosticName(skill.name)}`,
              text: skill.content,
            })),
          (id, text) =>
            editor.update(id, (skill) => {
              skill.content = text;
            }),
          snippets?.expandLoaded,
        );
      }),
    list: async () =>
      (await context.skill.list()).data.map((skill) => ({
        id: skill.id,
        text: skill.content,
      })),
    reload: () => context.skill.reload(),
  };
  const domains = [agents, skills];

  const log = (variant: NoticeVariant, details: string) => {
    (variant === "error" ? console.error : console.warn)(
      `[prompt-composer] ${details}`,
    );
  };
  const send = (notice: PublishedNotice) => {
    emit?.(notice).catch((error: unknown) => {
      log("warning", `A notice could not be sent. ${errorMessage(error)}`);
    });
  };

  /** Everything currently wrong, most actionable first: a toast is cut off. */
  const standingNotice = ():
    { notice: PublishedNotice; details: string } | undefined => {
    const notices: Notice[] = [];
    let variant: NoticeVariant = "warning";
    if (captureProblem !== undefined) {
      notices.push({ toast: captureProblem, details: captureProblem });
      variant = "error";
    }
    for (const domain of domains) {
      if (domain.pass.failure !== undefined) {
        const failure = `The ${domain.label} could not be composed and keep their native text. ${domain.pass.failure}`;
        notices.push({ toast: failure, details: failure });
        variant = "error";
      }
    }
    const incomplete = domains.flatMap((domain) => domain.pass.incomplete);
    if (incomplete.length > 0) {
      notices.push(incompleteNotice(incomplete, host.name));
    }
    for (const domain of domains) {
      if (domain.unplaced.length > 0) {
        const unplaced = `Another plugin changes ${domain.label} after Prompt Composer, so includes were not expanded in ${domain.unplaced.map(diagnosticName).join(", ")}.`;
        notices.push({ toast: unplaced, details: unplaced });
      }
    }
    if (snippets !== undefined && snippets.warnings.length > 0) {
      notices.push(warningsNotice(snippets.warnings, host.name));
    }
    if (optionsNotice !== undefined) {
      notices.push(optionsNotice);
    }
    return notices.length === 0
      ? undefined
      : {
          notice: {
            variant,
            message: notices.map((notice) => notice.toast).join(" "),
          },
          details: notices.map((notice) => notice.details).join("\n"),
        };
  };

  /** Logs and sends the standing notice when it differs from the last one sent. */
  const publish = () => {
    const standing = standingNotice();
    const key = JSON.stringify(standing?.notice);
    if (key === published) {
      return;
    }
    published = key;
    if (standing !== undefined) {
      log(standing.notice.variant, standing.details);
      send(standing.notice);
    }
  };

  const refreshSnippets = async (): Promise<void> => {
    let captured: CapturedSnippets;
    try {
      captured = await captureSnippets(discovery, environment, RETRY_ADVICE);
    } catch (error) {
      captureProblem =
        snippets === undefined
          ? `${captureFailure(error)} ${RETRY_ADVICE}`
          : `Prompt files could not be read again, so the snippets that loaded last are still used. ${RETRY_ADVICE} ${errorMessage(error)}`;
      return;
    }
    captureProblem = undefined;
    if (captured.digest === snippets?.digest) {
      return;
    }
    snippets = captured;
    for (const domain of domains) {
      if (domain.registration !== undefined) {
        await domain.reload();
      }
    }
  };

  /**
   * Checks that nothing put include markers into the domain after its
   * transform ran, and moves the transform to the end when something did.
   * Moves are limited per window so that two plugins which both insist on
   * running last cannot keep rebuilding the domain.
   */
  const verifyPlacement = async (domain: Domain): Promise<void> => {
    while (domain.registration !== undefined && !stopping.signal.aborted) {
      const listed = await domain.list();
      const { applied, failure } = domain.pass;
      const misplaced =
        failure === undefined
          ? listed.filter(
              ({ id, text }) =>
                hasIncludeMarker(text) && applied.get(id) !== text,
            )
          : [];
      if (misplaced.length === 0) {
        domain.unplaced = [];
        return;
      }
      const windowStart = now() - PLACEMENT_WINDOW_MS;
      domain.moves = domain.moves.filter((moved) => moved > windowStart);
      if (domain.moves.length >= PLACEMENT_ATTEMPTS) {
        domain.unplaced = misplaced.map(({ id }) => id);
        return;
      }
      domain.moves.push(now());
      const previous = domain.registration;
      domain.registration = undefined;
      // Disposed first: two registrations would expand a prompt twice, and
      // an escaped marker would not survive the second pass.
      await previous.dispose();
      domain.registration = await domain.register();
    }
  };

  // One at a time: a refresh or a move must finish before the next check.
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <Result>(
    task: () => Promise<Result>,
  ): Promise<Result | undefined> => {
    const run = queue.then(async () => {
      if (stopped()) {
        return undefined;
      }
      try {
        return await task();
      } catch (error) {
        if (!stopped()) {
          log(
            "error",
            `Prompt composition could not be checked. ${errorMessage(error)}`,
          );
        }
        return undefined;
      }
    });
    queue = run;
    return run;
  };
  const settle = (check: { refresh: boolean; retryPlacement?: boolean }) =>
    serialized(async () => {
      if (!ready) {
        return;
      }
      if (check.refresh) {
        await refreshSnippets();
      }
      for (const domain of domains) {
        if (check.retryPlacement === true) {
          domain.moves = [];
        }
        await verifyPlacement(domain);
      }
      publish();
    });

  // Subscribed before anything else so the updates the host publishes when
  // activation ends, after its config transforms registered, are not missed.
  const watch = async () => {
    const events = context.event.subscribe({
      types: ["agent.updated", "skill.updated", "plugin.updated"],
      signal: stopping.signal,
    });
    for await (const event of events) {
      // A changed plugin set re-registers the host's config transforms.
      await settle({
        refresh: false,
        retryPlacement: event.type === "plugin.updated",
      });
    }
  };
  watch().catch((error: unknown) => {
    if (!stopping.signal.aborted) {
      log(
        "warning",
        `Updates are no longer watched, so prompts are checked only when a prompt is submitted. ${errorMessage(error)}`,
      );
    }
  });

  await refreshSnippets();
  for (const domain of domains) {
    domain.registration = await domain.register();
  }

  await context.session.hook("prompt", async (event) => {
    await settle({ refresh: true });
    const expand = snippets?.expandLoaded;
    if (expand === undefined || !hasIncludeMarker(event.prompt.text)) {
      return;
    }
    const composed = composeLoaded(event.prompt.text, PROMPT_CONSUMER, expand);
    event.prompt.text = composed.text;
    if (composed.problems.length > 0) {
      const notice = incompleteNotice(
        [{ consumer: PROMPT_CONSUMER, problems: composed.problems }],
        host.name,
      );
      log("warning", notice.details);
      send({ variant: "warning", message: notice.toast });
    }
  });

  try {
    const registration = await context.rpc.register(promptComposerRpc, {
      status: async () => {
        await settle({ refresh: true });
        const standing = standingNotice();
        return { notices: standing === undefined ? [] : [standing.notice] };
      },
    });
    emit = (notice) => registration.events.emit("notice", { ...notice });
  } catch (error) {
    log(
      "warning",
      `Notices are only logged here because they cannot be sent to the TUI. ${errorMessage(error)}`,
    );
  }
  ready = true;
  publish();

  return () => {
    stopping.abort();
  };
}

/** The server plugin for one host on the generation-2 plugin API. */
export function createServer(
  host: Host,
  options: ServerOptions = {},
): Plugin.Plugin {
  return {
    id: "prompt-composer",
    setup: (context) => startComposer(host, context, options),
  };
}
