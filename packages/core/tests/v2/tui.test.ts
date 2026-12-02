import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { opencode } from "../../src/host.ts";
import { NOTICE_DURATION_MS, createTui } from "../../src/v2/tui.ts";
import { until } from "./fake-server.ts";
import { type FakeTuiOptions, fakeTui } from "./fake-tui.ts";

const VIEW = "prompt-composer.view-prompts";
const here = { directory: "/work/project" };

async function started(t: TestContext, options: FakeTuiOptions = {}) {
  const tui = fakeTui(options);
  const clock = { now: 1_000_000 };
  tui.state.agents = [
    { id: "build", system: "Build things." },
    { id: "plan" },
    { id: "compaction", system: "Summarize.", hidden: true },
  ];
  tui.state.skills = [
    { id: "verify", name: "verify", content: "# Verify\n\nRun the checks." },
    { id: "remote", name: "remote", content: "" },
  ];
  const cleanup = await createTui(opencode, { now: () => clock.now }).setup(
    tui.context,
  );
  const stop = () => (typeof cleanup === "function" ? cleanup() : undefined);
  t.after(stop);
  const shows = (title: string) =>
    until(() => tui.dialog()?.title === title, `"${title}" is shown`);
  const closes = () => until(() => tui.dialog() === undefined, "no dialog");
  /** Lets the plugin react to a dialog that closed without a choice. */
  const settle = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  return {
    tui,
    clock,
    stop,
    shows,
    closes,
    settle,
    view: () => tui.command(VIEW).run(),
  };
}

test("the viewer is a palette and slash command available in every input mode", async (t) => {
  const { tui } = await started(t);
  const command = tui.command(VIEW);
  assert.equal(command.title, "View prompts");
  assert.equal(command.palette, true);
  assert.deepEqual(command.slash, { name: "view-prompts" });
  assert.equal(command.mode, "global");
});

test("the viewer shows loaded agents and skills and goes back one level on Escape", async (t) => {
  const { tui, shows, closes, view } = await started(t);
  view();
  assert.deepEqual(tui.dialog(), {
    kind: "alert",
    title: "Loading prompts",
    message: "Reading loaded agent prompts and skills…",
  });
  await shows("View prompts");
  assert.deepEqual(tui.titles(), ["Agents", "Skills", "Problems"]);
  assert.equal(tui.state.syncs, 1);

  tui.pick("Agents");
  await shows("Loaded agent prompts");
  assert.deepEqual(tui.titles(), [
    "Agent: build",
    "Agent: plan (default prompt)",
    "Show hidden agents",
  ]);
  tui.pick("Agent: build");
  await shows("Agent: build");
  assert.deepEqual(tui.dialog(), {
    kind: "view",
    size: "xlarge",
    title: "Agent: build",
    text: "Build things.",
    footer: "↑/↓ scroll · pgup/pgdn page · home/end · esc back",
  });
  tui.escape();
  await shows("Loaded agent prompts");
  assert.equal(
    (tui.dialog() as { current?: string }).current,
    "agent:build",
    "the list returns to the entry that was read",
  );
  tui.pick("Agent: plan (default prompt)");
  await shows("Agent: plan (default prompt)");
  assert.equal(
    (tui.dialog() as { text: string }).text,
    "(no agent prompt — OpenCode's default prompt is used)",
  );
  tui.escape();
  await shows("Loaded agent prompts");
  tui.escape();
  await shows("View prompts");
  assert.equal((tui.dialog() as { current?: string }).current, "agents");

  tui.pick("Skills");
  await shows("Loaded skills");
  assert.deepEqual(tui.titles(), ["Skill: verify", "Skill: remote"]);
  tui.pick("Skill: remote");
  await shows("Skill: remote");
  assert.equal(
    (tui.dialog() as { text: string }).text,
    "(no skill text loaded — its body is read when the skill is used)",
  );
  tui.escape();
  await shows("Loaded skills");
  tui.escape();
  await shows("View prompts");
  tui.escape();
  await closes();
  assert.deepEqual(tui.toasts, []);
});

test("the viewer lists every current problem and the last prompt's in full", async (t) => {
  const { tui, shows, view } = await started(t);
  view();
  await shows("View prompts");
  assert.deepEqual((tui.dialog() as { options: unknown[] }).options.at(-1), {
    title: "Problems",
    value: "problems",
    description: "None",
  });
  tui.pick("Problems");
  await shows("Prompt Composer problems");
  assert.equal((tui.dialog() as { text: string }).text, "No current problems.");
  tui.escape();
  await shows("View prompts");
  assert.equal((tui.dialog() as { current?: string }).current, "problems");
  tui.escape();

  const at = Date.UTC(2026, 0, 2, 3, 4, 5);
  tui.state.status = {
    notices: [],
    problems: [],
    prompt: { at, problems: ['Prompt "c.md" does not exist.'] },
  };
  view();
  await shows("View prompts");
  assert.equal(
    (tui.dialog() as { options: { description?: string }[] }).options.at(-1)
      ?.description,
    "In the last submitted prompt",
  );
  tui.escape();

  tui.state.status = {
    notices: [{ variant: "warning", message: "First. And 1 more." }],
    problems: [
      'In agent "review": Prompt "a.md" does not exist.',
      'In agent "review": Prompt "b.md" does not exist.',
    ],
    prompt: { at, problems: ['Prompt "c.md" does not exist.'] },
  };
  view();
  await shows("View prompts");
  assert.equal(
    (tui.dialog() as { options: { description?: string }[] }).options.at(-1)
      ?.description,
    "2 current",
  );
  tui.pick("Problems");
  await shows("Prompt Composer problems");
  assert.equal(
    (tui.dialog() as { text: string }).text,
    [
      "Current problems",
      '- In agent "review": Prompt "a.md" does not exist.',
      '- In agent "review": Prompt "b.md" does not exist.',
      `The last submitted prompt (${new Date(at).toLocaleString()}). Write \\{{include:...}} to send a marker as written.`,
      '- Prompt "c.md" does not exist.',
    ].join("\n\n"),
  );
});

test("the hidden-agent choice applies at once and is kept for the next TUI", async (t) => {
  const stored = new Map<string, object>();
  const first = await started(t, { stored });
  first.view();
  await first.shows("View prompts");
  first.tui.pick("Agents");
  await first.shows("Loaded agent prompts");
  first.tui.pick("Show hidden agents");
  await until(
    () => first.tui.titles().includes("Hide hidden agents"),
    "hidden agents are listed",
  );
  assert.deepEqual(first.tui.titles(), [
    "Agent: build",
    "Agent: plan (default prompt)",
    "Agent: compaction (hidden)",
    "Hide hidden agents",
  ]);
  assert.deepEqual(stored.get("view-prompts"), { showHidden: true });

  const second = await started(t, { stored });
  second.view();
  await second.shows("View prompts");
  second.tui.pick("Agents");
  await second.shows("Loaded agent prompts");
  second.tui.pick("Hide hidden agents");
  await until(
    () => second.tui.titles().includes("Show hidden agents"),
    "hidden agents are left out",
  );
  assert.equal(
    second.tui.titles().includes("Agent: compaction (hidden)"),
    false,
  );
});

test("lists with nothing to show say so and offer the hidden-agent choice only when it applies", async (t) => {
  const { tui, shows, view } = await started(t);
  tui.state.agents = [{ id: "compaction", hidden: true }];
  tui.state.skills = [];
  view();
  await shows("View prompts");
  tui.pick("Agents");
  await shows("Loaded agent prompts");
  assert.deepEqual(tui.titles(), [
    "No agent prompts to show",
    "Show hidden agents",
  ]);
  assert.throws(() => tui.pick("No agent prompts to show"));
  tui.escape();
  await shows("View prompts");
  tui.pick("Skills");
  await shows("Loaded skills");
  assert.deepEqual(tui.titles(), ["No skills loaded"]);
});

test("oversized text is read in parts", async (t) => {
  const { tui, shows, view } = await started(t);
  tui.state.skills = [
    { id: "long", name: "long", content: "line\n".repeat(60_000) },
  ];
  view();
  await shows("View prompts");
  tui.pick("Skills");
  await shows("Loaded skills");
  tui.pick("Skill: long");
  await shows("Skill: long — parts");
  const parts = tui.titles();
  assert.ok(parts.length > 1);
  assert.equal(parts[1], `Part 2 of ${parts.length}`);
  tui.pick(parts[1]);
  await shows(`Skill: long — part 2/${parts.length}`);
  tui.escape();
  await shows("Skill: long — parts");
  assert.equal((tui.dialog() as { current?: string }).current, "1");
  tui.escape();
  await shows("Loaded skills");
});

test("a dialog that replaces a menu or a view ends the viewer instead of reopening over it", async (t) => {
  const { tui, shows, settle, view } = await started(t);
  view();
  await shows("View prompts");
  tui.interrupt();
  await settle();
  assert.equal(tui.dialog()?.title, "Elsewhere");

  view();
  await shows("View prompts");
  tui.pick("Agents");
  await shows("Loaded agent prompts");
  tui.pick("Agent: build");
  await shows("Agent: build");
  tui.interrupt();
  await settle();
  assert.equal(tui.dialog()?.title, "Elsewhere");
});

test("dismissing the loading dialog cancels the viewer", async (t) => {
  const { tui, settle, view } = await started(t);
  const release = tui.holdLoading();
  view();
  assert.equal(tui.dialog()?.title, "Loading prompts");
  tui.escape();
  release();
  await settle();
  assert.equal(tui.dialog(), undefined);
});

test("opening the viewer again supersedes the one still loading", async (t) => {
  const { tui, shows, settle, view } = await started(t);
  const release = tui.holdLoading();
  view();
  view();
  release();
  await shows("View prompts");
  tui.pick("Skills");
  await shows("Loaded skills");
  await settle();
  assert.equal(tui.dialog()?.title, "Loaded skills");
});

test("a failed load offers a retry that reads again", async (t) => {
  const { tui, shows, closes, view } = await started(t);
  tui.state.syncFailure = new Error("The server is not reachable.");
  view();
  await shows("View prompts");
  assert.deepEqual((tui.dialog() as { options: unknown[] }).options, [
    {
      title: "Retry viewing prompts",
      value: "retry",
      description: "The server is not reachable.",
    },
  ]);
  tui.pick("Retry viewing prompts");
  await until(() => tui.state.syncs === 2, "the lists are read again");
  await shows("View prompts");
  assert.deepEqual(tui.titles(), ["Retry viewing prompts"]);
  tui.state.syncFailure = undefined;
  tui.pick("Retry viewing prompts");
  await until(() => tui.titles().includes("Agents"), "the prompts are listed");
  tui.escape();
  await closes();

  tui.state.unloaded = true;
  view();
  await shows("View prompts");
  assert.deepEqual((tui.dialog() as { options: unknown[] }).options, [
    {
      title: "Retry viewing prompts",
      value: "retry",
      description: "Could not read loaded prompts from OpenCode.",
    },
  ]);
  tui.escape();
  await closes();
});

test("the viewer asks the server part to read prompt files first and says when it did not answer", async (t) => {
  const { tui, shows, closes, view } = await started(t);
  const before = tui.state.statusCalls.length;
  view();
  await shows("View prompts");
  assert.equal(tui.state.statusCalls.length, before + 1);
  assert.deepEqual(tui.state.statusCalls.at(-1), {
    input: {},
    request: { location: { directory: "/work/project" } },
  });
  tui.escape();
  await closes();

  tui.state.status = new Error("unknown rpc");
  view();
  await shows("View prompts");
  assert.deepEqual((tui.dialog() as { options: unknown[] }).options.at(-1), {
    title: "Prompt Composer's server part did not answer",
    value: "\u0000placeholder",
    description: "Prompts are shown as OpenCode loaded them last.",
    disabled: true,
  });
  tui.pick("Agents");
  await shows("Loaded agent prompts");
});

test("paging keys scroll the open view and pass through otherwise", async (t) => {
  const { tui, shows, view } = await started(t);
  assert.equal(tui.press("pagedown"), "unbound");
  view();
  await shows("View prompts");
  await until(() => tui.mode === "modal", "the dialog mode is active");
  // A dialog without a view: the key goes on to whatever else binds it.
  assert.equal(tui.press("pagedown"), "passed");
  tui.pick("Agents");
  await shows("Loaded agent prompts");
  tui.pick("Agent: build");
  await shows("Agent: build");
  await until(() => tui.mode === "modal", "the dialog mode is active");
  for (const key of ["pageup", "pagedown", "home", "end"]) {
    assert.equal(tui.press(key), "handled");
  }
  assert.deepEqual(tui.scrolled(), [
    [-0.5, "viewport"],
    [0.5, "viewport"],
    [-1, "content"],
    [1, "content"],
  ]);
  tui.escape();
  await shows("Loaded agent prompts");
  await until(() => tui.mode === "modal", "the dialog mode is active");
  assert.equal(tui.press("pagedown"), "passed");

  // A scroll box the host removed while its view is still open takes no key.
  tui.pick("Agent: build");
  await shows("Agent: build");
  assert.equal(tui.press("pagedown"), "handled");
  tui.destroyScroll();
  assert.equal(tui.press("pagedown"), "passed");
});

test("standing notices are shown at start and after a reconnect, once each", async (t) => {
  const tui = fakeTui();
  const clock = { now: 1_000_000 };
  tui.state.status = {
    notices: [
      { variant: "warning", message: "Some includes were not expanded." },
    ],
  };
  const cleanup = await createTui(opencode, { now: () => clock.now }).setup(
    tui.context,
  );
  t.after(() => (typeof cleanup === "function" ? cleanup() : undefined));
  await until(() => tui.toasts.length === 1, "the notice is shown");
  assert.deepEqual(tui.toasts, [
    {
      title: "Prompt Composer",
      message: "Some includes were not expanded.",
      variant: "warning",
      duration: NOTICE_DURATION_MS,
    },
  ]);
  tui.reconnect();
  await until(
    () => tui.state.statusCalls.length === 2,
    "status is asked again",
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(tui.toasts.length, 1);

  clock.now += NOTICE_DURATION_MS;
  tui.state.status = {
    notices: [
      { variant: "warning", message: "Some includes were not expanded." },
      { variant: "error", message: "Prompt files could not be read." },
    ],
  };
  tui.reconnect();
  await until(() => tui.toasts.length === 2, "the new notice is shown");
  assert.equal(tui.toasts[1].variant, "error");
  assert.equal(tui.toasts[1].message, "Prompt files could not be read.");
});

test("a notice that arrives while another is up is shown together with it", async (t) => {
  const { tui, clock } = await started(t);
  tui.notify({ variant: "error", message: "Standing" }, here);
  clock.now += NOTICE_DURATION_MS - 1;
  tui.notify({ variant: "warning", message: "From a prompt" }, here);
  assert.deepEqual(tui.toasts.at(-1), {
    title: "Prompt Composer",
    message: "Standing\n\nFrom a prompt",
    variant: "error",
    duration: NOTICE_DURATION_MS,
  });
  // The same notice again is not listed twice, and the oldest gives way.
  tui.notify({ variant: "warning", message: "From a prompt" }, here);
  assert.equal(tui.toasts.at(-1)?.message, "Standing\n\nFrom a prompt");
  tui.notify({ variant: "warning", message: "Third" }, here);
  tui.notify({ variant: "warning", message: "Fourth" }, here);
  assert.deepEqual(tui.toasts.at(-1), {
    title: "Prompt Composer",
    message: "From a prompt\n\nThird\n\nFourth",
    variant: "warning",
    duration: NOTICE_DURATION_MS,
  });

  // Once the toast has gone, the next notice stands alone.
  clock.now += NOTICE_DURATION_MS;
  tui.notify({ variant: "warning", message: "Later" }, here);
  assert.equal(tui.toasts.at(-1)?.message, "Later");
});

test("a server part that does not answer at start shows nothing and does not stop the plugin", async (t) => {
  const tui = fakeTui();
  tui.state.status = new Error("unknown rpc");
  const cleanup = await createTui(opencode).setup(tui.context);
  t.after(() => (typeof cleanup === "function" ? cleanup() : undefined));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(tui.toasts, []);
  assert.equal(tui.command(VIEW).title, "View prompts");
});

test("notices the server part sends are shown for this location only", async (t) => {
  const { tui, clock } = await started(t);
  tui.notify(
    { variant: "warning", message: "Elsewhere" },
    { directory: "/work/other" },
  );
  assert.deepEqual(tui.toasts, []);
  tui.notify({ variant: "warning", message: "Here" }, here);
  clock.now += NOTICE_DURATION_MS;
  tui.notify({ variant: "error", message: "Here too" }, here);
  clock.now += NOTICE_DURATION_MS;
  tui.notify({ variant: "info", message: "Not a notice" }, here);
  tui.notify("nonsense", here);
  assert.deepEqual(
    tui.toasts.map(({ message, variant }) => ({ message, variant })),
    [
      { message: "Here", variant: "warning" },
      { message: "Here too", variant: "error" },
    ],
  );
  // A problem that recurs is reported again when the server part sends it again.
  tui.notify({ variant: "warning", message: "Here" }, here);
  assert.equal(tui.toasts.length, 3);
  // What was already shown is not repeated when the standing notices are read.
  tui.state.status = { notices: [{ variant: "warning", message: "Here" }] };
  tui.reconnect();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(tui.toasts.length, 3);
});

test("a long notice is cut to fit a toast", async (t) => {
  const { tui } = await started(t);
  tui.notify({ variant: "warning", message: "x".repeat(2000) }, here);
  assert.equal(tui.toasts[0].message.length, 600);
  assert.match(
    tui.toasts[0].message,
    /^x+…\n\n\/view-prompts lists every problem under Problems\.$/,
  );
});

test("notices shown together take no more room than one", async (t) => {
  const { tui } = await started(t);
  tui.notify({ variant: "warning", message: "a".repeat(500) }, here);
  assert.equal(tui.toasts.at(-1)?.message, "a".repeat(500));
  tui.notify({ variant: "warning", message: "Short." }, here);
  tui.notify({ variant: "warning", message: "c".repeat(500) }, here);
  const message = tui.toasts.at(-1)?.message ?? "";
  assert.equal(message.length, 600);
  // The short notice is whole, the long ones share what is left, and the
  // viewer is named for the rest.
  assert.match(
    message,
    /^a{260,}…\n\nShort\.\n\nc{260,}…\n\n\/view-prompts lists every problem under Problems\.$/,
  );
});

test("cleanup stops listening and ends an open view", async (t) => {
  const { tui, stop, shows, settle, view } = await started(t);
  view();
  await shows("View prompts");
  tui.pick("Agents");
  await shows("Loaded agent prompts");
  tui.pick("Agent: build");
  await shows("Agent: build");
  assert.equal(tui.listening, 2);
  await stop();
  assert.equal(tui.listening, 0);
  await settle();
  // The viewer destroyed its view; the host then closes the emptied dialog.
  tui.escape();
  await settle();
  assert.equal(tui.dialog(), undefined);
  tui.notify({ variant: "warning", message: "Late" }, here);
  assert.deepEqual(tui.toasts, []);
});
