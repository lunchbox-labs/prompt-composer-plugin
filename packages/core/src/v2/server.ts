import { resolve } from "node:path";
import type { Plugin } from "@opencode/plugin";
import {
  type IncompleteConsumer,
  captureFailure,
  composeLoaded,
  firstProblem,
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
  ESCAPE_HINT,
  type NoticeVariant,
  type PromptProblems,
  type PublishedNotice,
  type Status,
  promptComposerRpc,
} from "./rpc.ts";

type Context = Plugin.Context;
type Registration = Awaited<ReturnType<Context["agent"]["transform"]>>;

/** How many times a transform is moved behind later edits within one window before it is left where it is. */
export const PLACEMENT_ATTEMPTS = 3;
export const PLACEMENT_WINDOW_MS = 10_000;
/**
 * How many times a transform is moved within the longer window. Another
 * plugin that also insists on running last answers every move at once, so a
 * contest uses these up at the pace of the short window, in under a minute,
 * and is then held to this many rebuilds per window instead of three every
 * ten seconds without end. The host itself also causes moves, one each time
 * it reloads the plugins listed after this one, such as a local plugin whose
 * source was saved, and publishes nothing that tells the two apart. Five
 * minutes keeps that case rare, a save every 25 seconds throughout, and lets
 * it recover by itself, where a count since setup would end composition.
 */
export const PLACEMENT_MOVES = 12;
export const PLACEMENT_CONTEST_MS = 5 * 60_000;
/** How long a prompt waits for prompt files to be read again. */
export const REFRESH_TIMEOUT_MS = 5000;

export interface ServerOptions {
  /** Injectable for isolated tests. */
  environment?: NodeJS.ProcessEnv;
  /** Injectable clock, in milliseconds since the epoch, for tests. */
  now?: () => number;
  /** Injectable monotonic clock, in milliseconds, for tests. */
  elapsed?: () => number;
  /** Replaces `REFRESH_TIMEOUT_MS` in tests. */
  refreshTimeoutMs?: number;
}

const RETRY_ADVICE =
  "Prompt files are read again when the next prompt is submitted.";
const PROMPT_CONSUMER =
  "the submitted prompt (typed text or a command's template)";
/** Skills that exist only in the host's registry have this path scheme. */
const REGISTRY_SKILL = "skill://";
/** Where the problems a toast has no room for are listed. */
const listedInViewer = (remaining: number): string =>
  `/view-prompts lists ${remaining} more under Problems.`;

interface Mention {
  start: number;
  end: number;
  text: string;
}
interface Attachments {
  files?: { mention?: Mention }[];
  agents?: { mention?: Mention }[];
  skills?: { mention?: Mention }[];
}
interface Replacement {
  start: number;
  end: number;
  length: number;
}

/**
 * Moves the mentions that follow a replaced marker by how much the text
 * before them grew or shrank. A mention is moved only when its offsets name
 * its own text in the submitted prompt, which is how offsets counted in
 * another unit than string positions are told apart.
 */
function shiftMentions(
  prompt: Attachments,
  submitted: string,
  replacements: readonly Replacement[],
): void {
  for (const attachment of [
    ...(prompt.files ?? []),
    ...(prompt.agents ?? []),
    ...(prompt.skills ?? []),
  ]) {
    const mention = attachment.mention;
    if (
      mention === undefined ||
      mention.text === "" ||
      submitted.slice(mention.start, mention.end) !== mention.text
    ) {
      continue;
    }
    const shift = replacements
      .filter((replacement) => replacement.end <= mention.start)
      .reduce(
        (sum, replacement) =>
          sum + replacement.length - (replacement.end - replacement.start),
        0,
      );
    mention.start += shift;
    mention.end += shift;
  }
}

interface Entry {
  id: string;
  consumer: string;
  text: string | undefined;
  /** Set for an entry that is listed but never composed. */
  native?: boolean;
}

/** What one run of a transform left in each entry, and what it could not expand. */
interface Pass {
  applied: Map<string, string>;
  incomplete: IncompleteConsumer[];
  failure?: string;
}

/** A read of the prompt files, kept until a check has used its result. */
interface Capture {
  result: Promise<CapturedSnippets>;
  settled: boolean;
  /** A check stopped waiting for it, so no later check waits for it again. */
  late: boolean;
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
  /**
   * Names the registration that composes. A registration that was replaced
   * does nothing from the moment its successor is requested, so two of them
   * never expand the same text twice, whether or not the host has let go of
   * the older one.
   */
  active: object | undefined;
  /** When the transform was moved, oldest first, within the longer window. */
  moves: number[];
  /** Which limit keeps the transform where it is while `unplaced` has entries. */
  limit: "window" | "contest";
  /** Entries whose includes stay unexpanded because the transform is no longer moved. */
  unplaced: string[];
  /** Why the last move failed, until a later check finds the transform in place. */
  moveFailure?: string;
  /** Registers a transform that composes while `active` is the given token. */
  readonly transform: (token: object) => Promise<Registration>;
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
      if (
        expand === undefined ||
        entry.native === true ||
        native.trim() === ""
      ) {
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
  // The move windows must not follow the wall clock when it is set back.
  const elapsed = options.elapsed ?? (() => performance.now());
  const refreshTimeoutMs = options.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS;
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
  let capturing: Capture | undefined;
  let digest: string | undefined;
  /** The latest prompt's problems and the session it was submitted in. */
  let promptProblems: (PromptProblems & { sessionID: string }) | undefined;
  let published: string | undefined;
  // Until setup has registered everything there is nothing to check or report.
  let ready = false;
  let emit: ((notice: PublishedNotice) => Promise<void>) | undefined;

  const agents: Domain = {
    label: "agent prompts",
    pass: { applied: new Map(), incomplete: [] },
    registration: undefined,
    active: undefined,
    moves: [],
    limit: "window",
    unplaced: [],
    transform: (token) =>
      context.agent.transform((editor) => {
        if (agents.active !== token) {
          return;
        }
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
    active: undefined,
    moves: [],
    limit: "window",
    unplaced: [],
    transform: (token) =>
      context.skill.transform((editor) => {
        if (skills.active !== token) {
          return;
        }
        skills.pass = composePass(
          () =>
            editor.list().map((skill) => ({
              id: skill.id,
              consumer: `skill ${diagnosticName(skill.name)}`,
              text: skill.content,
              // A skill that is not a file on disk, such as a built-in or
              // MCP skill, may load its body outside the transforms; leaving
              // all of them alone keeps every use of a skill the same.
              native: skill.path.startsWith(REGISTRY_SKILL),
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

  /**
   * Everything currently wrong, most actionable first: a toast is cut off.
   * `problems` lists each one in full for the viewer and the log.
   */
  const standing = ():
    { notice: PublishedNotice; problems: string[] } | undefined => {
    const toasts: string[] = [];
    const problems: string[] = [];
    let variant: NoticeVariant = "warning";
    const add = (problem: string) => {
      toasts.push(problem);
      problems.push(problem);
    };
    if (captureProblem !== undefined) {
      add(captureProblem);
      variant = "error";
    }
    for (const domain of domains) {
      if (domain.pass.failure !== undefined) {
        add(
          `The ${domain.label} could not be composed and keep their native text. ${domain.pass.failure}`,
        );
        variant = "error";
      }
    }
    const incomplete = domains.flatMap((domain) => domain.pass.incomplete);
    if (incomplete.length > 0) {
      toasts.push(incompleteNotice(incomplete, listedInViewer).toast);
      problems.push(
        ...incomplete.flatMap(({ consumer, problems: found }) =>
          found.map((problem) => `In ${consumer}: ${problem}`),
        ),
      );
    }
    for (const domain of domains) {
      const held = domain.unplaced.length > 0;
      if (domain.moveFailure !== undefined) {
        add(
          `Prompt Composer could not move behind a later change to ${domain.label}, so includes it adds are not expanded.${
            held ? "" : " The move is tried again at the next check."
          } ${domain.moveFailure}`,
        );
      }
      if (held) {
        const [moves, span] =
          domain.limit === "contest"
            ? [PLACEMENT_MOVES, `${PLACEMENT_CONTEST_MS / 60_000} minutes`]
            : [PLACEMENT_ATTEMPTS, `${PLACEMENT_WINDOW_MS / 1000} seconds`];
        add(
          `Includes were not expanded in ${domain.unplaced.map(diagnosticName).join(", ")}, because ${domain.label} keep changing after Prompt Composer has expanded them. It tried to move behind the change ${moves} times in ${span} and tries again after that time. Another plugin that also runs last can cause this, and so can a local plugin listed after Prompt Composer that is reloaded on every save: list that plugin before Prompt Composer in \`plugins\`, or load it from a \`plugins/\` directory such as \`.opencode/plugins/\`, which OpenCode activates before every listed plugin.`,
        );
      }
    }
    if (snippets !== undefined && snippets.warnings.length > 0) {
      toasts.push(warningsNotice(snippets.warnings, listedInViewer).toast);
      problems.push(...snippets.warnings);
    }
    if (optionsNotice !== undefined) {
      add(optionsNotice.toast);
    }
    return toasts.length === 0
      ? undefined
      : { notice: { variant, message: toasts.join(" ") }, problems };
  };

  /** Logs and sends the standing notice when it differs from the last one sent. */
  const publish = () => {
    const current = standing();
    const key = JSON.stringify(current?.notice);
    if (key === published) {
      return;
    }
    published = key;
    if (current !== undefined) {
      log(current.notice.variant, current.problems.join("\n"));
      send(current.notice);
    }
  };

  // Set once the checks are defined, before the first capture starts: a late
  // capture that settles is used by a check at once.
  const lateCapture: { check?: () => void } = {};
  /**
   * One capture at a time. It is kept until a check has used its result, so
   * one that settles after a check gave up on it serves the next check.
   */
  const capture = (): Capture => {
    if (capturing === undefined) {
      const started: Capture = {
        result: captureSnippets(discovery, environment, RETRY_ADVICE),
        settled: false,
        late: false,
      };
      const settled = () => {
        started.settled = true;
        // A check gave up on it, so nothing else would use it before the
        // next prompt, which should read the files afresh.
        if (started.late) {
          lateCapture.check?.();
        }
      };
      started.result.then(settled, settled);
      capturing = started;
    }
    return capturing;
  };

  const refreshSnippets = async (): Promise<void> => {
    const unusable = (reason: string, advice = RETRY_ADVICE) =>
      snippets === undefined
        ? `${reason}, so no includes were expanded; agents, commands and skills keep their native text. ${advice}`
        : `${reason}, so the snippets that loaded last are still used. ${advice}`;
    const slow = unusable(
      `Prompt files took more than ${refreshTimeoutMs / 1000} seconds to read`,
      "The read is still running: its result is used as soon as it finishes, and no new read starts until then.",
    );
    const current = capture();
    // A capture a check already gave up on is not waited for again.
    if (current.late && !current.settled) {
      captureProblem = slow;
      return;
    }
    let captured: CapturedSnippets;
    let capturedDigest: string;
    let timer: NodeJS.Timeout | undefined;
    let used = true;
    try {
      const result = current.settled
        ? await current.result
        : await Promise.race([
            current.result,
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => {
                // Marked at once, so a capture that settles before this check
                // goes on is still handed to the next one.
                current.late = true;
                resolve(undefined);
              }, refreshTimeoutMs);
            }),
          ]);
      if (result === undefined) {
        used = false;
        captureProblem = slow;
        return;
      }
      captured = result;
      capturedDigest = captured.digest();
    } catch (error) {
      captureProblem =
        snippets === undefined
          ? `${captureFailure(error)} ${RETRY_ADVICE}`
          : `${unusable("Prompt files could not be read again")} ${errorMessage(error)}`;
      return;
    } finally {
      clearTimeout(timer);
      if (used && capturing === current) {
        capturing = undefined;
      }
    }
    captureProblem = undefined;
    if (capturedDigest === digest) {
      return;
    }
    snippets = captured;
    digest = capturedDigest;
    for (const domain of domains) {
      if (domain.registration !== undefined) {
        await domain.reload();
      }
    }
  };

  /** Registers a transform for the domain and makes it the one that composes. */
  const register = async (domain: Domain): Promise<Registration> => {
    const token = {};
    const previous = domain.active;
    domain.active = token;
    try {
      return await domain.transform(token);
    } catch (error) {
      // The earlier registration, if any, composes again.
      domain.active = previous;
      throw error;
    }
  };

  /**
   * Checks that nothing put include markers into the domain after its
   * transform ran, and moves the transform to the end when something did.
   * Moves are limited per window, a short and a longer one, so that two
   * plugins which both insist on running last cannot keep rebuilding the
   * domain.
   */
  const verifyPlacement = async (domain: Domain): Promise<void> => {
    while (domain.registration !== undefined && !stopped()) {
      const listed = await domain.list();
      if (stopped()) {
        return;
      }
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
        domain.moveFailure = undefined;
        return;
      }
      const contestStart = elapsed() - PLACEMENT_CONTEST_MS;
      const windowStart = elapsed() - PLACEMENT_WINDOW_MS;
      domain.moves = domain.moves.filter((moved) => moved > contestStart);
      const recent = domain.moves.filter((moved) => moved > windowStart);
      if (
        domain.moves.length >= PLACEMENT_MOVES ||
        recent.length >= PLACEMENT_ATTEMPTS
      ) {
        domain.limit =
          domain.moves.length >= PLACEMENT_MOVES ? "contest" : "window";
        domain.unplaced = misplaced.map(({ id }) => id);
        return;
      }
      // Not held any more: what this attempt leads to is reported instead.
      domain.unplaced = [];
      domain.moves.push(elapsed());
      const previous = domain.registration;
      // Registered before the earlier one is disposed, so the host never
      // rebuilds the domain without a transform that composes. The earlier
      // one stops composing as soon as its successor is requested.
      try {
        domain.registration = await register(domain);
      } catch (error) {
        domain.moveFailure = errorMessage(error);
        return;
      }
      domain.moveFailure = undefined;
      try {
        await previous.dispose();
      } catch (error) {
        log(
          "warning",
          `An earlier transform for ${domain.label} could not be removed. It no longer changes anything. ${errorMessage(error)}`,
        );
      }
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
          // The set of plugins changed, which is how a contest with one of
          // them ends, and the host registers its own transforms again.
          domain.moves = [];
        }
        await verifyPlacement(domain);
      }
      publish();
    });

  lateCapture.check = () => {
    // Checks never reject; they log what went wrong.
    settle({ refresh: true }).catch(() => undefined);
  };

  // Subscribed before anything else so the updates the host publishes when
  // activation ends, after its config transforms registered, are not missed.
  const watch = async () => {
    const events = context.event.subscribe({
      types: ["agent.updated", "skill.updated", "plugin.updated"],
      signal: stopping.signal,
    });
    for await (const event of events) {
      // The subscription is not limited to this location: a server shared
      // by several projects delivers every project's updates.
      if (
        event.location !== undefined &&
        event.location.directory !== context.location.directory
      ) {
        continue;
      }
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
    domain.registration = await register(domain);
  }

  await context.session.hook("prompt", async (event) => {
    await settle({ refresh: true });
    // The viewer lists the latest prompt's problems until that session sends
    // a prompt without any. Other sessions, such as a subagent's, submit
    // prompts of their own that the user did not write.
    if (promptProblems?.sessionID === event.sessionID) {
      promptProblems = undefined;
    }
    const expand = snippets?.expandLoaded;
    const submitted = event.prompt.text;
    if (expand === undefined || !hasIncludeMarker(submitted)) {
      return;
    }
    const replacements: Replacement[] = [];
    const composed = composeLoaded(submitted, PROMPT_CONSUMER, expand, {
      replaced: (start, end, replacement) =>
        replacements.push({ start, end, length: replacement.length }),
    });
    if (composed.text !== submitted) {
      event.prompt.text = composed.text;
      shiftMentions(event.prompt, submitted, replacements);
    }
    if (composed.problems.length > 0) {
      promptProblems = {
        sessionID: event.sessionID,
        at: now(),
        problems: composed.problems,
      };
      log(
        "warning",
        [
          `Some includes were not expanded in ${PROMPT_CONSUMER}.`,
          ...composed.problems,
        ].join("\n- "),
      );
      send({
        variant: "warning",
        message: `Some includes were not expanded in ${PROMPT_CONSUMER}. ${firstProblem(composed.problems, listedInViewer)} ${ESCAPE_HINT}`,
      });
    }
  });

  try {
    const registration = await context.rpc.register(promptComposerRpc, {
      status: async (): Promise<Status> => {
        await settle({ refresh: true });
        const current = standing();
        return {
          notices: current === undefined ? [] : [current.notice],
          problems: current?.problems ?? [],
          ...(promptProblems === undefined
            ? {}
            : {
                prompt: {
                  at: promptProblems.at,
                  problems: promptProblems.problems,
                },
              }),
        };
      },
    });
    emit = (notice) => registration.events.emit("notice", { ...notice });
  } catch (error) {
    log(
      "warning",
      `Notices are only written to the server's standard error because they cannot be sent to the TUI. ${errorMessage(error)}`,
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
