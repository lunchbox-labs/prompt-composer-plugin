import type { Plugin } from "@opencode/plugin";

export interface FakeAgent {
  id: string;
  system?: string;
  hidden?: boolean;
}
export interface FakeSkill {
  id: string;
  name?: string;
  content: string;
}
interface Listed {
  id: string;
}
type Transform<Editor> = (editor: Editor) => void;
type EventType = "agent.updated" | "skill.updated" | "plugin.updated";

interface AgentEditor {
  list(): FakeAgent[];
  get(id: string): FakeAgent | undefined;
  update(id: string, update: (agent: FakeAgent) => void): void;
  remove(id: string): void;
}
interface SkillEditor {
  list(): Required<FakeSkill>[];
  get(id: string): Required<FakeSkill> | undefined;
  add(skill: Required<FakeSkill>): void;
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
    const next = JSON.stringify(this.build());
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
    this.registered++;
    const remove = this.add(transform);
    return Promise.resolve({
      dispose: () => {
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

export interface FakeServerOptions {
  directory: string;
  pluginOptions?: Record<string, unknown>;
  /** Makes `rpc.register` reject, as a host without plugin RPC would. */
  rpcUnavailable?: boolean;
}

export function fakeServer(options: FakeServerOptions) {
  const subscribers = new Set<{
    types: readonly string[];
    push: (type: EventType) => void;
  }>();
  const emit = (type: EventType) => {
    for (const subscriber of subscribers) {
      if (subscriber.types.includes(type)) {
        subscriber.push(type);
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
      add: (skill) => entries.set(skill.id, { ...skill }),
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
    prompt: { text: string };
  }) => Promise<void> | void)[] = [];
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
          const pending: EventType[] = [];
          let wake: (() => void) | undefined;
          const subscriber = {
            types: subscription.types,
            push: (type: EventType) => {
              pending.push(type);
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
              return {
                done: false as const,
                value: { type: pending.shift()! },
              };
            },
          };
        },
      }),
    },
    session: {
      hook: (
        name: string,
        callback: (event: { prompt: { text: string } }) => Promise<void> | void,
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
    async prompt(text: string): Promise<string> {
      const event = { prompt: { text } };
      for (const hook of promptHooks) {
        await hook(event);
      }
      return event.prompt.text;
    },
    /** Calls the plugin's `status` RPC method as a TUI would. */
    async status(): Promise<{
      notices: { variant: string; message: string }[];
    }> {
      if (status === undefined) {
        throw new Error("The status method is not registered.");
      }
      return (await status()) as {
        notices: { variant: string; message: string }[];
      };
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
