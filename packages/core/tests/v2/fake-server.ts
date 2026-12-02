import type { Plugin } from "@opencode/plugin";

export interface FakeAgent {
  id: string;
  system?: string;
  hidden?: boolean;
}
export interface FakeSkill {
  id: string;
  name?: string;
  /** Where the skill's file is; a `skill://` path for one kept only in the registry. */
  path?: string;
  content: string;
}
export interface FakeMention {
  start: number;
  end: number;
  text: string;
}
/** What a client submits: the text and the attachments its mentions name. */
export interface FakePrompt {
  text: string;
  files?: { mention?: FakeMention }[];
  agents?: { mention?: FakeMention }[];
  skills?: { mention?: FakeMention }[];
}
interface Listed {
  id: string;
}
type Transform<Editor> = (editor: Editor) => void;
type EventType = "agent.updated" | "skill.updated" | "plugin.updated";
interface FakeEvent {
  type: EventType;
  location: { directory: string };
}

interface AgentEditor {
  list(): FakeAgent[];
  get(id: string): FakeAgent | undefined;
  update(id: string, update: (agent: FakeAgent) => void): void;
  remove(id: string): void;
}
interface SkillEditor {
  list(): Required<FakeSkill>[];
  get(id: string): Required<FakeSkill> | undefined;
  add(skill: FakeSkill): void;
  update(id: string, update: (skill: Required<FakeSkill>) => void): void;
  remove(id: string): void;
}

/**
 * A transformable domain as the host keeps it: every read replays the
 * registered transforms, in registration order, over a fresh base, and a
 * registration, disposal or reload that changes the result publishes the
 * domain's update event.
 */
class FakeDomain<Info extends Listed, Editor extends { list(): Info[] }> {
  readonly transforms: Transform<Editor>[] = [];
  registered = 0;
  disposed = 0;
  reloads = 0;
  lists = 0;
  /** Makes listing fail inside a transform, as a host fault would. */
  failing = false;
  /** Makes the next registrations or disposals reject, as a host fault would. */
  rejectRegister = 0;
  rejectDispose = 0;
  /** Every state the host built for its listeners, oldest first. */
  readonly builds: Info[][] = [];
  private published: string | undefined;
  private readonly makeEditor: (entries: Map<string, Info>) => Editor;
  private readonly updated: () => void;

  constructor(
    makeEditor: (entries: Map<string, Info>) => Editor,
    updated: () => void,
  ) {
    this.makeEditor = makeEditor;
    this.updated = updated;
  }

  build(): Info[] {
    const entries = new Map<string, Info>();
    const editor = this.makeEditor(entries);
    if (this.failing) {
      editor.list = () => {
        throw new Error("The editor is unavailable.");
      };
    }
    for (const transform of this.transforms) {
      transform(editor);
    }
    return [...entries.values()];
  }

  notify(): void {
    const built = this.build();
    this.builds.push(built);
    const next = JSON.stringify(built);
    if (next !== this.published) {
      this.published = next;
      this.updated();
    }
  }

  /** Registers a transform as the host or another plugin would. */
  add(transform: Transform<Editor>): () => void {
    this.transforms.push(transform);
    this.notify();
    return () => {
      const index = this.transforms.indexOf(transform);
      if (index !== -1) {
        this.transforms.splice(index, 1);
        this.notify();
      }
    };
  }

  readonly transform = (transform: Transform<Editor>) => {
    if (this.rejectRegister > 0) {
      this.rejectRegister--;
      return Promise.reject(new Error("The transform was not registered."));
    }
    this.registered++;
    const remove = this.add(transform);
    return Promise.resolve({
      dispose: () => {
        if (this.rejectDispose > 0) {
          this.rejectDispose--;
          return Promise.reject(new Error("The transform was not removed."));
        }
        this.disposed++;
        remove();
        return Promise.resolve();
      },
    });
  };

  readonly reload = () => {
    this.reloads++;
    this.notify();
    return Promise.resolve();
  };

  readonly list = () => {
    this.lists++;
    return Promise.resolve({ data: structuredClone(this.build()) });
  };
}

export interface FakeStatus {
  notices: { variant: string; message: string }[];
  problems: string[];
  prompt?: { at: number; problems: string[] };
}

export interface FakeServerOptions {
  directory: string;
  pluginOptions?: Record<string, unknown>;
  /** Makes `rpc.register` reject, as a host without plugin RPC would. */
  rpcUnavailable?: boolean;
}

export function fakeServer(options: FakeServerOptions) {
  const subscribers = new Set<{
    types: readonly string[];
    push: (event: FakeEvent) => void;
  }>();
  /**
   * Publishes an event from a location, this one unless another directory
   * is given: a plugin's subscription receives every location's events.
   */
  const emit = (type: EventType, directory: string = options.directory) => {
    for (const subscriber of subscribers) {
      if (subscriber.types.includes(type)) {
        subscriber.push({ type, location: { directory } });
      }
    }
  };
  const agents = new FakeDomain<FakeAgent, AgentEditor>(
    (entries) => ({
      list: () => [...entries.values()],
      get: (id) => entries.get(id),
      update: (id, update) => {
        const agent = entries.get(id) ?? { id };
        entries.set(id, agent);
        update(agent);
      },
      remove: (id) => entries.delete(id),
    }),
    () => emit("agent.updated"),
  );
  const skills = new FakeDomain<Required<FakeSkill>, SkillEditor>(
    (entries) => ({
      list: () => [...entries.values()],
      get: (id) => entries.get(id),
      add: (skill) =>
        entries.set(skill.id, {
          name: skill.id,
          path: `/skills/${skill.id}/SKILL.md`,
          ...skill,
        }),
      update: (id, update) => {
        const skill = entries.get(id);
        if (skill !== undefined) {
          update(skill);
        }
      },
      remove: (id) => entries.delete(id),
    }),
    () => emit("skill.updated"),
  );
  const promptHooks: ((event: {
    sessionID: string;
    messageID: string;
    delivery: string;
    prompt: FakePrompt;
  }) => Promise<void> | void)[] = [];
  let admitted = 0;
  const notices: { variant: string; message: string }[] = [];
  let status: (() => Promise<unknown>) | undefined;

  const context = {
    options: options.pluginOptions ?? {},
    location: { directory: options.directory },
    agent: {
      transform: agents.transform,
      reload: agents.reload,
      list: agents.list,
    },
    skill: {
      transform: skills.transform,
      reload: skills.reload,
      list: skills.list,
    },
    event: {
      subscribe: (subscription: {
        types: readonly string[];
        signal: AbortSignal;
      }) => ({
        [Symbol.asyncIterator]() {
          const pending: FakeEvent[] = [];
          let wake: (() => void) | undefined;
          const subscriber = {
            types: subscription.types,
            push: (event: FakeEvent) => {
              pending.push(event);
              wake?.();
            },
          };
          subscribers.add(subscriber);
          subscription.signal.addEventListener("abort", () => wake?.(), {
            once: true,
          });
          return {
            next: async () => {
              while (pending.length === 0 && !subscription.signal.aborted) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
              }
              if (subscription.signal.aborted) {
                subscribers.delete(subscriber);
                return { done: true as const, value: undefined };
              }
              return { done: false as const, value: pending.shift()! };
            },
          };
        },
      }),
    },
    session: {
      hook: (
        name: string,
        callback: (event: { prompt: FakePrompt }) => Promise<void> | void,
      ) => {
        if (name === "prompt") {
          promptHooks.push(callback);
        }
        return Promise.resolve({ dispose: () => Promise.resolve() });
      },
    },
    rpc: {
      register: (
        _definition: unknown,
        handlers: { status: () => Promise<unknown> },
      ) => {
        if (options.rpcUnavailable === true) {
          return Promise.reject(new Error("RPC is not available."));
        }
        status = handlers.status;
        return Promise.resolve({
          dispose: () => Promise.resolve(),
          events: {
            emit: (
              _name: string,
              notice: { variant: string; message: string },
            ) => {
              notices.push(notice);
              return Promise.resolve();
            },
          },
        });
      },
    },
  };

  return {
    context: context as unknown as Plugin.Context,
    agents,
    skills,
    /** Notices the plugin sent to TUIs, in order. */
    notices,
    emit,
    /** Whether anything still listens for host events. */
    get watched() {
      return subscribers.size > 0;
    },
    /** Admits a prompt as the host does and returns the text the session receives. */
    async prompt(text: string, sessionID = "ses_user"): Promise<string> {
      return (await this.submit({ text }, sessionID)).text;
    },
    /** Admits a prompt with its attachments and returns what the session receives. */
    async submit(
      prompt: FakePrompt,
      sessionID = "ses_user",
    ): Promise<FakePrompt> {
      const event = {
        sessionID,
        messageID: `msg_${++admitted}`,
        delivery: "steer",
        prompt: structuredClone(prompt),
      };
      for (const hook of promptHooks) {
        await hook(event);
      }
      return event.prompt;
    },
    /** Calls the plugin's `status` RPC method as a TUI would. */
    async status(): Promise<FakeStatus> {
      if (status === undefined) {
        throw new Error("The status method is not registered.");
      }
      return (await status()) as FakeStatus;
    },
    /** The agents the host would serve now, by id. */
    systems(): Record<string, string | undefined> {
      return Object.fromEntries(
        agents.build().map((agent) => [agent.id, agent.system]),
      );
    },
    contents(): Record<string, string> {
      return Object.fromEntries(
        skills.build().map((skill) => [skill.id, skill.content]),
      );
    },
  };
}

/** Waits until the plugin's asynchronous reaction to an event is visible. */
export async function until(
  condition: () => boolean,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting until ${description}.`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}
