import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { opencode } from "../../src/host.ts";
import { MAX_PROMPT_BYTES, MAX_SNIPPET_BYTES } from "../../src/include-core.ts";
import {
  PLACEMENT_ATTEMPTS,
  PLACEMENT_CONTEST_MS,
  PLACEMENT_MOVES,
  PLACEMENT_WINDOW_MS,
  createServer,
} from "../../src/v2/server.ts";
import { type FakeServerOptions, fakeServer, until } from "./fake-server.ts";

async function fixture(
  t: TestContext,
  options: Partial<FakeServerOptions> & { refreshTimeoutMs?: number } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "prompt-v2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "work", "project");
  const prompts = join(project, ".opencode", "prompts");
  await mkdir(prompts, { recursive: true });
  const logs: string[] = [];
  t.mock.method(console, "warn", (line: string) => logs.push(line));
  t.mock.method(console, "error", (line: string) => logs.push(line));
  const clock = { now: 1_000_000 };
  const host = fakeServer({ directory: project, ...options });
  const plugin = createServer(opencode, {
    environment: { XDG_CONFIG_HOME: join(root, "config") },
    now: () => clock.now,
    elapsed: () => clock.now,
    refreshTimeoutMs: options.refreshTimeoutMs,
  });
  const start = async () => {
    const cleanup = await plugin.setup(host.context);
    const stop = () => (typeof cleanup === "function" ? cleanup() : undefined);
    t.after(stop);
    return stop;
  };
  return {
    root,
    project,
    host,
    logs,
    clock,
    start,
    snippet: (name: string, text: string) =>
      writeFile(join(prompts, name), text),
    /** Loads an agent the way the host's config transforms do, after every plugin's setup. */
    loadAgent: (id: string, system: string) =>
      host.agents.add((editor) => {
        editor.update(id, (agent) => {
          agent.system = system;
        });
      }),
    loadSkill: (id: string, content: string, path?: string) =>
      host.skills.add((editor) => {
        editor.add({ id, content, ...(path === undefined ? {} : { path }) });
      }),
  };
}

test("agents the host loads after setup are composed once the transform moves behind them", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "  Evidence\n");
  await f.start();
  f.loadAgent("review", "Before\n\n{{include:body.md}}\n\nAfter");
  f.loadAgent("plain", "No markers");
  await until(
    () => f.host.systems().review === "Before\n\nEvidence\n\nAfter",
    "the agent prompt is composed",
  );
  assert.equal(f.host.systems().plain, "No markers");
  assert.equal(f.host.agents.disposed, 1);
  assert.equal(f.host.agents.registered, 2);
  assert.deepEqual((await f.host.status()).notices, []);
  assert.deepEqual(f.host.notices, []);
  assert.deepEqual(f.logs, []);
});

test("skills are composed where the host keeps them and bodies without text are left alone", async (t) => {
  const f = await fixture(t);
  await f.snippet("verification.md", "Run the checks.");
  await f.start();
  f.loadSkill("verify", "# Verify\n\n{{include:verification.md}}");
  f.loadSkill("lazy", "");
  await until(
    () => f.host.contents().verify === "# Verify\n\nRun the checks.",
    "the skill body is composed",
  );
  assert.equal(f.host.contents().lazy, "");
  assert.deepEqual((await f.host.status()).notices, []);
});

test("an escaped marker stays literal however often the host rebuilds", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  f.loadAgent("docs", "Write \\{{include:body.md}} to include a snippet.");
  await until(
    () =>
      f.host.systems().docs ===
      "Write {{include:body.md}} to include a snippet.",
    "the escaped marker is unescaped",
  );
  await f.host.status();
  await f.host.agents.reload();
  await f.host.status();
  assert.equal(
    f.host.systems().docs,
    "Write {{include:body.md}} to include a snippet.",
  );
  assert.equal(f.host.agents.registered, 2);
});

test("a submitted prompt is admitted with its includes expanded", async (t) => {
  const f = await fixture(t);
  await f.snippet("check.md", "Check the diff.");
  await f.start();
  assert.equal(
    await f.host.prompt("{{include:check.md}} Focus on src/api."),
    "Check the diff. Focus on src/api.",
  );
  assert.equal(await f.host.prompt("Nothing to expand"), "Nothing to expand");
  assert.equal(
    await f.host.prompt("Send \\{{include:check.md}} literally"),
    "Send {{include:check.md}} literally",
  );
  assert.deepEqual(f.host.notices, []);
});

test("an include that fails in a prompt stays as written and is reported to the TUI", async (t) => {
  const f = await fixture(t);
  await f.snippet("check.md", "Check the diff.");
  await f.start();
  assert.equal(
    await f.host.prompt(
      "{{include:check.md}} Review this. {{include:missing.md}} {{include:../outside.md}}",
    ),
    "Check the diff. Review this. {{include:missing.md}} {{include:../outside.md}}",
  );
  assert.deepEqual(f.host.notices, [
    {
      variant: "warning",
      message:
        'Some includes were not expanded in the submitted prompt (typed text or a command\'s template). Prompt "missing.md" does not exist in the discovered prompts directories. Include chain: "missing.md". The marker was left as written. /view-prompts lists 1 more under Problems. Write \\{{include:...}} to send a marker as written.',
    },
  ]);
  // The problem belongs to that prompt, so it is not a standing notice, but
  // the viewer can still list it.
  const status = await f.host.status();
  assert.deepEqual(status.notices, []);
  assert.deepEqual(status.problems, []);
  assert.equal(status.prompt?.at, f.clock.now);
  assert.equal(status.prompt.problems.length, 2);
  assert.match(
    status.prompt.problems[1],
    /^Prompt includes require a safe relative \.md or \.txt file path\..* The marker was left as written\.$/,
  );
  // Another session's prompt, such as a subagent's, leaves them listed; a
  // prompt without problems in the same session ends them.
  await f.host.prompt("{{include:check.md}} for the subagent", "ses_subagent");
  assert.equal((await f.host.status()).prompt?.problems.length, 2);
  await f.host.prompt("Nothing to expand");
  assert.deepEqual(await f.host.status(), { notices: [], problems: [] });
});

test("a problem in any session's prompt replaces the listed ones", async (t) => {
  const f = await fixture(t);
  await f.start();
  await f.host.prompt("{{include:first.md}}");
  await f.host.prompt("{{include:second.md}}", "ses_subagent");
  const { prompt } = await f.host.status();
  assert.equal(prompt?.problems.length, 1);
  assert.match(prompt.problems[0], /^Prompt "second\.md" does not exist/);
  // The session that had the earlier problem cannot clear the later one.
  await f.host.prompt("Clean");
  assert.equal((await f.host.status()).prompt?.problems.length, 1);
});

test("in a prompt, an absent optional include and a failing include inside a snippet expand to nothing", async (t) => {
  const f = await fixture(t);
  await f.snippet(
    "outer.md",
    "Outer {{include?:absent.md}}{{include:missing.md}}end",
  );
  await f.start();
  assert.equal(
    await f.host.prompt("A {{include?:absent.md}}B {{include:outer.md}}"),
    "A B Outer end",
  );
  assert.equal(f.host.notices.length, 1);
  assert.match(
    f.host.notices[0].message,
    /Prompt "missing\.md" does not exist in the discovered prompts directories\. In "outer\.md" at 1:29\. Include chain: "outer\.md" -> "missing\.md"\. Write/,
  );
});

test("a pasted prompt larger than the limit still has its includes expanded", async (t) => {
  const f = await fixture(t);
  await f.snippet("check.md", "Check the diff.");
  await f.start();
  const pasted = "x".repeat(MAX_PROMPT_BYTES + 1);
  assert.equal(
    await f.host.prompt(`{{include:check.md}}\n${pasted}`),
    `Check the diff.\n${pasted}`,
  );
  assert.deepEqual(f.host.notices, []);
});

test("includes may add up to the size limit to a prompt and no more", async (t) => {
  const f = await fixture(t);
  // Four snippets of the largest size add exactly the limit.
  await f.snippet("big.md", "y".repeat(MAX_SNIPPET_BYTES));
  await f.start();
  const within = "{{include:big.md}}".repeat(4);
  assert.equal(
    (await f.host.prompt(`Typed. ${within}`)).length,
    "Typed. ".length + MAX_PROMPT_BYTES,
  );
  assert.equal(f.host.notices.length, 0);

  const over = `Typed. ${within}{{include:big.md}}`;
  assert.equal(await f.host.prompt(over), over);
  assert.equal(f.host.notices.length, 1);
  assert.match(
    f.host.notices[0].message,
    /The includes add more than the 256 KiB limit to the prompt\..* Its native text was kept unexpanded\./,
  );
});

test("mentions after an expanded include move with the text they name", async (t) => {
  const f = await fixture(t);
  await f.snippet("check.md", "Check the diff.");
  await f.start();
  const text =
    "@first {{include:check.md}} @second \\{{include:check.md}} @third {{include:missing.md}} @last";
  const mention = (name: string) => ({
    start: text.indexOf(name),
    end: text.indexOf(name) + name.length,
    text: name,
  });
  const admitted = await f.host.submit({
    text,
    files: [{ mention: mention("@first") }, { mention: mention("@second") }],
    agents: [{ mention: mention("@third") }, {}],
    skills: [
      { mention: mention("@last") },
      // Offsets that do not name the mention's text are in another unit.
      { mention: { start: 40, end: 45, text: "@cells" } },
    ],
  });
  assert.equal(
    admitted.text,
    "@first Check the diff. @second {{include:check.md}} @third {{include:missing.md}} @last",
  );
  for (const attachment of [
    ...(admitted.files ?? []),
    ...(admitted.agents ?? []),
    admitted.skills?.[0] ?? {},
  ]) {
    const moved = attachment.mention;
    if (moved !== undefined) {
      assert.equal(admitted.text.slice(moved.start, moved.end), moved.text);
    }
  }
  assert.deepEqual(admitted.files?.[0].mention, mention("@first"));
  assert.deepEqual(admitted.skills?.[1].mention, {
    start: 40,
    end: 45,
    text: "@cells",
  });
});

test("mentions stay where they are when nothing in the prompt expands", async (t) => {
  const f = await fixture(t);
  await f.start();
  const prompt = {
    text: "Look at @file and {{include:missing.md}}",
    files: [{ mention: { start: 8, end: 13, text: "@file" } }],
  };
  assert.deepEqual(await f.host.submit(prompt), prompt);
  assert.deepEqual(await f.host.submit({ text: "Plain @file" }), {
    text: "Plain @file",
  });
});

test("a prompt that only a failing include inside a snippet would leave empty keeps its text", async (t) => {
  const f = await fixture(t);
  await f.snippet("outer.md", "{{include:missing.md}}");
  await f.start();
  assert.equal(
    await f.host.prompt("{{include:outer.md}}"),
    "{{include:outer.md}}",
  );
  assert.match(
    f.host.notices[0].message,
    /Its native text was kept because nothing else was left\./,
  );
});

test("edited snippets apply from the next prompt, and unchanged ones rebuild nothing", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "First");
  await f.start();
  f.loadAgent("review", "{{include:body.md}}");
  await until(() => f.host.systems().review === "First", "composed");
  await f.host.status();
  const reloads = f.host.agents.reloads;
  await f.host.prompt("unchanged");
  assert.equal(f.host.agents.reloads, reloads);
  await f.snippet("body.md", "Second");
  await f.host.prompt("changed");
  assert.equal(f.host.systems().review, "Second");
  assert.equal(f.host.agents.reloads, reloads + 1);
  assert.equal(f.host.skills.reloads, reloads + 1);
});

test("the status method reads prompt files again before answering", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "First");
  await f.start();
  f.loadAgent("review", "{{include:body.md}}");
  await until(() => f.host.systems().review === "First", "composed");
  await f.snippet("body.md", "Second");
  assert.deepEqual((await f.host.status()).notices, []);
  assert.equal(f.host.systems().review, "Second");
});

/**
 * Makes looking up the project's config directory fail while `denied` is
 * set, as a directory the process may not inspect does on every platform.
 */
function denyProjectLookup(t: TestContext, project: string) {
  const directory = join(project, ".opencode");
  const stat = fs.stat;
  const lookup = {
    denied: true,
    /** Set to hold the lookup instead; the returned function lets it finish. */
    held: undefined as Promise<void> | undefined,
  };
  t.mock.method(fs, "stat", async (...args: Parameters<typeof stat>) => {
    if (args[0] === directory) {
      await lookup.held;
      if (lookup.denied) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
    }
    return stat(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return lookup;
}

test("prompt files that cannot be read leave native text until a later prompt reads them", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  const lookup = denyProjectLookup(t, f.project);
  await f.start();
  f.loadAgent("review", "Review. {{include:body.md}}");
  const { notices } = await f.host.status();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].variant, "error");
  assert.match(
    notices[0].message,
    /^Prompt files could not be read, so no includes were expanded; agents, commands and skills keep their native text\. .* Prompt files are read again when the next prompt is submitted\.$/,
  );
  assert.equal(f.host.systems().review, "Review. {{include:body.md}}");
  assert.equal(
    await f.host.prompt("{{include:body.md}}"),
    "{{include:body.md}}",
  );
  assert.deepEqual(f.host.notices, notices);

  lookup.denied = false;
  assert.equal(await f.host.prompt("{{include:body.md}}"), "Evidence");
  assert.equal(f.host.systems().review, "Review. Evidence");
  assert.deepEqual((await f.host.status()).notices, []);
});

test("a failed re-read keeps the snippets that loaded last and reports it", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  const lookup = denyProjectLookup(t, f.project);
  lookup.denied = false;
  await f.start();
  f.loadAgent("review", "{{include:body.md}}");
  await until(() => f.host.systems().review === "Evidence", "composed");
  await f.snippet("body.md", "Newer");
  lookup.denied = true;
  assert.equal(await f.host.prompt("{{include:body.md}}"), "Evidence");
  assert.equal(f.host.systems().review, "Evidence");
  const { notices } = await f.host.status();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].variant, "error");
  assert.match(
    notices[0].message,
    /^Prompt files could not be read again, so the snippets that loaded last are still used\./,
  );

  lookup.denied = false;
  assert.equal(await f.host.prompt("{{include:body.md}}"), "Newer");
  assert.equal(f.host.systems().review, "Newer");
  assert.deepEqual((await f.host.status()).notices, []);
});

test("a standing problem is sent when it changes, not at every check", async (t) => {
  const f = await fixture(t);
  await f.start();
  f.loadAgent("review", "Review. {{include:missing.md}}");
  await until(() => f.host.notices.length === 1, "the problem is sent");
  assert.match(
    f.host.notices[0].message,
    /^Some includes were not expanded in agent "review"\. Prompt "missing\.md" does not exist/,
  );
  assert.equal(f.host.systems().review, "Review. ");
  await f.host.prompt("again");
  await f.host.prompt("and again");
  assert.equal(f.host.notices.length, 1);
  assert.deepEqual((await f.host.status()).notices, f.host.notices);

  await f.snippet("missing.md", "Found");
  await f.host.prompt("fixed");
  assert.equal(f.host.systems().review, "Review. Found");
  assert.deepEqual((await f.host.status()).notices, []);
  assert.equal(f.host.notices.length, 1);

  await rm(join(f.project, ".opencode", "prompts", "missing.md"));
  await f.host.prompt("broken again");
  assert.equal(f.host.notices.length, 2);
});

test("an agent that its includes would leave empty keeps its native text", async (t) => {
  const f = await fixture(t);
  await f.start();
  f.loadAgent("review", "{{include:missing.md}}");
  await until(() => f.host.notices.length === 1, "the problem is sent");
  assert.equal(f.host.systems().review, "{{include:missing.md}}");
  assert.match(
    f.host.notices[0].message,
    /Its native text was kept because nothing else was left\./,
  );
  // The kept marker is what the transform left, so it is not moved again.
  await f.host.status();
  assert.equal(f.host.agents.registered, 2);
});

test("a transform that keeps being overtaken stops moving, reports it and moves again after the window", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  let overtake = f.loadAgent("review", "{{include:body.md}}");
  for (let moves = 1; moves <= PLACEMENT_ATTEMPTS; moves++) {
    await until(
      () => f.host.agents.registered === 1 + moves,
      `the transform moved ${moves} times`,
    );
    await f.host.status();
    assert.equal(f.host.systems().review, "Evidence");
    overtake();
    overtake = f.loadAgent("review", "{{include:body.md}}");
  }
  const { notices } = await f.host.status();
  assert.equal(f.host.agents.registered, 1 + PLACEMENT_ATTEMPTS);
  assert.equal(f.host.systems().review, "{{include:body.md}}");
  assert.deepEqual(notices, [
    {
      variant: "warning",
      message:
        'Includes were not expanded in "review", because agent prompts keep changing after Prompt Composer has expanded them. It tried to move behind the change 3 times in 10 seconds and tries again after that time. Another plugin that also runs last can cause this, and so can a local plugin listed after Prompt Composer that is reloaded on every save: list that plugin before Prompt Composer in `plugins`, or load it from a `plugins/` directory such as `.opencode/plugins/`, which OpenCode activates before every listed plugin.',
    },
  ]);
  assert.deepEqual(f.host.notices, notices);

  f.clock.now += PLACEMENT_WINDOW_MS;
  await f.host.prompt("after the window");
  assert.equal(f.host.systems().review, "Evidence");
  assert.deepEqual((await f.host.status()).notices, []);
});

test("a change to the loaded plugins lets an overtaken transform move again at once", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  let overtake = f.loadSkill("verify", "{{include:body.md}}");
  for (let moves = 1; moves <= PLACEMENT_ATTEMPTS; moves++) {
    await until(
      () => f.host.skills.registered === 1 + moves,
      `the transform moved ${moves} times`,
    );
    await f.host.status();
    overtake();
    overtake = f.loadSkill("verify", "{{include:body.md}}");
  }
  assert.match(
    (await f.host.status()).notices[0].message,
    /^Includes were not expanded in "verify", because skills keep changing/,
  );
  f.host.emit("plugin.updated");
  await until(
    () => f.host.contents().verify === "Evidence",
    "the skill is composed again",
  );
  assert.deepEqual((await f.host.status()).notices, []);
});

test("a transform the host fails inside keeps native text and reports it instead of throwing", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  f.loadAgent("review", "{{include:body.md}}");
  await until(() => f.host.systems().review === "Evidence", "composed");
  f.host.agents.failing = true;
  assert.doesNotThrow(() => f.host.agents.build());
  const { notices } = await f.host.status();
  assert.deepEqual(notices, [
    {
      variant: "error",
      message:
        "The agent prompts could not be composed and keep their native text. The editor is unavailable.",
    },
  ]);
  const registered = f.host.agents.registered;
  await f.host.status();
  assert.equal(f.host.agents.registered, registered);

  f.host.agents.failing = false;
  await f.host.agents.reload();
  assert.deepEqual((await f.host.status()).notices, []);
});

test("plugin options are reported as ignored", async (t) => {
  const f = await fixture(t, { pluginOptions: { prompts: "elsewhere" } });
  await f.start();
  assert.deepEqual((await f.host.status()).notices, [
    {
      variant: "warning",
      message: 'Plugin options are not supported and were ignored: "prompts".',
    },
  ]);
  assert.deepEqual(f.host.notices, (await f.host.status()).notices);
});

test("without plugin RPC the plugin still composes and logs what it cannot send", async (t) => {
  const f = await fixture(t, { rpcUnavailable: true });
  await f.snippet("body.md", "Evidence");
  await f.start();
  f.loadAgent("review", "{{include:body.md}} {{include:missing.md}}");
  await until(() => f.host.systems().review === "Evidence ", "composed");
  await f.host.prompt("check");
  assert.deepEqual(f.host.notices, []);
  assert.match(
    f.logs[0],
    /^\[prompt-composer\] Notices are only written to the server's standard error because they cannot be sent to the TUI\. RPC is not available\.$/,
  );
  assert.ok(
    f.logs.some((line) =>
      line.includes('In agent "review": Prompt "missing.md" does not exist'),
    ),
  );
});

test("the log lists every problem while the notice names the first", async (t) => {
  const f = await fixture(t);
  await f.start();
  f.loadAgent("review", "Review. {{include:a.md}} {{include:b.md}}");
  await until(() => f.host.notices.length === 1, "the problem is sent");
  assert.match(
    f.host.notices[0].message,
    /\/view-prompts lists 1 more under Problems\.$/,
  );
  assert.doesNotMatch(f.host.notices[0].message, /\blog\b/);
  const { problems } = await f.host.status();
  assert.equal(problems.length, 2);
  assert.match(
    problems[0],
    /^In agent "review": Prompt "a\.md" does not exist/,
  );
  assert.match(
    problems[1],
    /^In agent "review": Prompt "b\.md" does not exist/,
  );
  assert.equal(f.logs.length, 1);
  assert.match(f.logs[0], /"a\.md" does not exist/);
  assert.match(f.logs[0], /"b\.md" does not exist/);
});

test("cleanup stops watching the host", async (t) => {
  const f = await fixture(t);
  const stop = await f.start();
  assert.equal(f.host.watched, true);
  await stop();
  await until(() => !f.host.watched, "the subscription ended");
  const lists = f.host.agents.lists;
  f.loadAgent("review", "{{include:body.md}}");
  f.host.emit("plugin.updated");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.host.agents.lists, lists);
});

test("project prompts nearest the session directory win over outer and global ones", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.root, "config", "opencode", "prompts"), {
    recursive: true,
  });
  await writeFile(
    join(f.root, "config", "opencode", "prompts", "body.md"),
    "global",
  );
  await writeFile(
    join(f.root, "config", "opencode", "prompts", "global-only.md"),
    "global only",
  );
  await mkdir(join(f.root, "work", ".opencode", "prompts"), {
    recursive: true,
  });
  await writeFile(
    join(f.root, "work", ".opencode", "prompts", "body.md"),
    "outer",
  );
  await writeFile(
    join(f.root, "work", ".opencode", "prompts", "outer-only.md"),
    "outer only",
  );
  await f.snippet("body.md", "nearest");
  await f.start();
  assert.equal(
    await f.host.prompt(
      "{{include:body.md}} / {{include:outer-only.md}} / {{include:global-only.md}}",
    ),
    "nearest / outer only / global only",
  );
});

test("prompts submitted together are admitted in turn and rebuild once for one edit", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "First");
  await f.start();
  f.loadAgent("review", "{{include:body.md}}");
  await until(() => f.host.systems().review === "First", "composed");
  await f.host.status();
  const reloads = f.host.agents.reloads;
  await f.snippet("body.md", "Second");
  assert.deepEqual(
    await Promise.all([
      f.host.prompt("{{include:body.md}} one"),
      f.host.prompt("{{include:body.md}} two"),
      f.host.status(),
    ]),
    ["Second one", "Second two", { notices: [], problems: [] }],
  );
  assert.equal(f.host.agents.reloads, reloads + 1);
  assert.equal(f.host.systems().review, "Second");
});

test("a prompt submitted after cleanup is still admitted with the snippets that loaded last", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "First");
  const stop = await f.start();
  await stop();
  await f.snippet("body.md", "Second");
  assert.equal(await f.host.prompt("{{include:body.md}}"), "First");
});

test("skills kept only in the host's registry are never composed", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  f.loadSkill("file", "{{include:body.md}}");
  // An MCP skill is listed empty until its body has loaded, then inline.
  const unloaded = f.loadSkill("docs", "", "skill://docs/SKILL.md");
  await until(() => f.host.contents().file === "Evidence", "composed");
  unloaded();
  f.loadSkill("docs", "Write {{include:body.md}}.", "skill://docs/SKILL.md");
  const status = await f.host.status();
  assert.equal(f.host.contents().docs, "Write {{include:body.md}}.");
  assert.equal(f.host.contents().file, "Evidence");
  assert.deepEqual(status, { notices: [], problems: [] });
});

test("a move never lets the host serve unexpanded or twice-expanded text", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  await f.host.status();
  const before = f.host.agents.builds.length;
  f.loadAgent("review", "{{include:body.md}} \\{{include:body.md}}");
  await until(() => f.host.agents.disposed === 1, "the transform moved");
  await f.host.status();
  // The first build is the other plugin's edit itself; every later one is
  // the host rebuilding while the transform moves behind it.
  const during = f.host.agents.builds.slice(before + 1);
  assert.ok(during.length >= 2, "the move rebuilt the agents");
  for (const build of during) {
    assert.deepEqual(
      build.map((agent) => agent.system),
      ["Evidence {{include:body.md}}"],
    );
  }
  assert.equal(f.host.agents.transforms.length, 2);
});

test("a transform that cannot be registered again stays where it is and is moved at the next check", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  await f.host.status();
  f.host.agents.rejectRegister = 1;
  f.loadAgent("review", "{{include:body.md}} \\{{include:body.md}}");
  await until(() => f.host.notices.length === 1, "the failure is sent");
  assert.deepEqual(f.host.notices, [
    {
      variant: "warning",
      message:
        "Prompt Composer could not move behind a later change to agent prompts, so includes it adds are not expanded. The move is tried again at the next check. The transform was not registered.",
    },
  ]);
  assert.equal(f.host.agents.disposed, 0);
  assert.equal(
    f.host.systems().review,
    "{{include:body.md}} \\{{include:body.md}}",
  );
  // The transform that stayed still composes what comes before it.
  f.host.agents.transforms.unshift((editor) => {
    editor.update("early", (agent) => {
      agent.system = "{{include:body.md}}";
    });
  });
  assert.equal(f.host.systems().early, "Evidence");

  const status = await f.host.status();
  assert.deepEqual(status, { notices: [], problems: [] });
  assert.equal(f.host.systems().review, "Evidence {{include:body.md}}");
  assert.equal(f.host.agents.disposed, 1);
});

test("a transform the host does not remove stops composing once it is replaced", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  await f.host.status();
  f.host.skills.rejectDispose = 1;
  f.loadSkill("verify", "{{include:body.md}} \\{{include:body.md}}");
  await until(() => f.host.skills.registered === 2, "the transform moved");
  const status = await f.host.status();
  // Both registrations run in every build; only the later one composes.
  assert.equal(f.host.skills.transforms.length, 3);
  assert.equal(f.host.contents().verify, "Evidence {{include:body.md}}");
  assert.deepEqual(status, { notices: [], problems: [] });
  assert.equal(f.host.skills.registered, 2);
  assert.ok(
    f.logs.some((line) =>
      line.includes(
        "An earlier transform for skills could not be removed. It no longer changes anything. The transform was not removed.",
      ),
    ),
  );
});

test("updates from another location are ignored", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  let overtake = f.loadAgent("review", "{{include:body.md}}");
  for (let moves = 1; moves <= PLACEMENT_ATTEMPTS; moves++) {
    await until(
      () => f.host.agents.registered === 1 + moves,
      `the transform moved ${moves} times`,
    );
    await f.host.status();
    overtake();
    overtake = f.loadAgent("review", "{{include:body.md}}");
  }
  await f.host.status();
  // Let the checks this location's own updates asked for finish first.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const lists = f.host.agents.lists;
  f.host.emit("plugin.updated", join(f.root, "elsewhere"));
  f.host.emit("agent.updated", join(f.root, "elsewhere"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.host.agents.lists, lists);
  // The bound on moves still holds: a check does not move the transform.
  await f.host.status();
  assert.equal(f.host.agents.registered, 1 + PLACEMENT_ATTEMPTS);
  assert.equal(f.host.systems().review, "{{include:body.md}}");
});

test("a contest that outlasts the short window stops for the longer one and then resumes", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  let overtake = f.loadAgent("review", "{{include:body.md}}");
  for (let moves = 1; moves <= PLACEMENT_MOVES; moves++) {
    await until(
      () => f.host.agents.registered === 1 + moves,
      `the transform moved ${moves} times`,
    );
    await f.host.status();
    overtake();
    overtake = f.loadAgent("review", "{{include:body.md}}");
    f.clock.now += PLACEMENT_WINDOW_MS;
  }
  const held = {
    variant: "warning",
    message: `Includes were not expanded in "review", because agent prompts keep changing after Prompt Composer has expanded them. It tried to move behind the change ${PLACEMENT_MOVES} times in 5 minutes and tries again after that time. Another plugin that also runs last can cause this, and so can a local plugin listed after Prompt Composer that is reloaded on every save: list that plugin before Prompt Composer in \`plugins\`, or load it from a \`plugins/\` directory such as \`.opencode/plugins/\`, which OpenCode activates before every listed plugin.`,
  };
  assert.deepEqual((await f.host.status()).notices, [held]);

  // The short window passing changes nothing, and the notice is sent once.
  f.clock.now += PLACEMENT_WINDOW_MS;
  f.host.emit("agent.updated");
  await f.host.status();
  assert.equal(f.host.agents.registered, 1 + PLACEMENT_MOVES);
  assert.equal(f.host.agents.transforms.length, 2);
  assert.deepEqual(f.host.notices, [held]);

  f.clock.now += PLACEMENT_CONTEST_MS;
  assert.deepEqual(await f.host.status(), { notices: [], problems: [] });
  assert.equal(f.host.agents.registered, 2 + PLACEMENT_MOVES);
  assert.equal(f.host.systems().review, "Evidence");
});

test("plugins the host reloads now and then never end composition", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  let reloaded = f.loadAgent("review", "{{include:body.md}}");
  // A reload of the plugins listed later registers the host's transforms
  // again behind this one, and only the agents are reported as updated.
  for (let reload = 1; reload <= 3 * PLACEMENT_MOVES; reload++) {
    f.clock.now += 60_000;
    reloaded();
    reloaded = f.loadAgent("review", "{{include:body.md}}");
    await until(
      () => f.host.systems().review === "Evidence",
      `the agent is composed after reload ${reload}`,
    );
    await f.host.status();
  }
  assert.deepEqual(f.host.notices, []);
  assert.deepEqual(await f.host.status(), { notices: [], problems: [] });
});

test("a change of the host's plugins starts both limits again", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  let reactivated = f.loadAgent("review", "{{include:body.md}}");
  for (let change = 1; change <= PLACEMENT_MOVES + 3; change++) {
    reactivated();
    reactivated = f.loadAgent("review", "{{include:body.md}}");
    f.host.emit("plugin.updated");
    await until(
      () => f.host.systems().review === "Evidence",
      `the agent is composed after plugin change ${change}`,
    );
    await f.host.status();
  }
  assert.ok(f.host.agents.registered > 1 + PLACEMENT_MOVES);
  assert.deepEqual(f.host.notices, []);
  assert.deepEqual(await f.host.status(), { notices: [], problems: [] });
});

test("a move that keeps failing until the limit is not announced as tried again", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  await f.host.status();
  f.host.agents.rejectRegister = PLACEMENT_ATTEMPTS;
  f.loadAgent("review", "{{include:body.md}}");
  for (let attempt = 0; attempt <= PLACEMENT_ATTEMPTS; attempt++) {
    await f.host.status();
  }
  assert.equal(f.host.agents.rejectRegister, 0);
  assert.deepEqual((await f.host.status()).notices, [
    {
      variant: "warning",
      message:
        'Prompt Composer could not move behind a later change to agent prompts, so includes it adds are not expanded. The transform was not registered. Includes were not expanded in "review", because agent prompts keep changing after Prompt Composer has expanded them. It tried to move behind the change 3 times in 10 seconds and tries again after that time. Another plugin that also runs last can cause this, and so can a local plugin listed after Prompt Composer that is reloaded on every save: list that plugin before Prompt Composer in `plugins`, or load it from a `plugins/` directory such as `.opencode/plugins/`, which OpenCode activates before every listed plugin.',
    },
  ]);

  f.clock.now += PLACEMENT_WINDOW_MS;
  assert.deepEqual(await f.host.status(), { notices: [], problems: [] });
  assert.equal(f.host.systems().review, "Evidence");
});

test("a move that fails once a hold has ended is reported as tried again", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  await f.start();
  let overtake = f.loadAgent("review", "{{include:body.md}}");
  for (let moves = 1; moves <= PLACEMENT_ATTEMPTS; moves++) {
    await until(
      () => f.host.agents.registered === 1 + moves,
      `the transform moved ${moves} times`,
    );
    await f.host.status();
    overtake();
    overtake = f.loadAgent("review", "{{include:body.md}}");
  }
  assert.match(
    (await f.host.status()).notices[0].message,
    /^Includes were not expanded in "review"/,
  );
  // Let the checks the host's own updates asked for finish first.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await f.host.status();

  f.clock.now += PLACEMENT_WINDOW_MS;
  f.host.agents.rejectRegister = 1;
  assert.deepEqual((await f.host.status()).notices, [
    {
      variant: "warning",
      message:
        "Prompt Composer could not move behind a later change to agent prompts, so includes it adds are not expanded. The move is tried again at the next check. The transform was not registered.",
    },
  ]);
});

test("cleanup during a check leaves the transform where it is", async (t) => {
  const f = await fixture(t);
  await f.snippet("body.md", "Evidence");
  const stop = await f.start();
  await f.host.status();
  const list = f.host.agents.list;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  (f.host.context.agent as { list: unknown }).list = async () => {
    await held;
    return list();
  };
  f.loadAgent("review", "{{include:body.md}}");
  await new Promise((resolve) => setTimeout(resolve, 20));
  await stop();
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.host.agents.registered, 1);
  assert.equal(f.host.agents.disposed, 0);
});

test("a prompt does not wait for prompt files that take too long to read", async (t) => {
  const f = await fixture(t, { refreshTimeoutMs: 1000 });
  await f.snippet("body.md", "First");
  f.loadAgent("review", "{{include:body.md}}");
  const lookup = denyProjectLookup(t, f.project);
  lookup.denied = false;
  await f.start();
  assert.equal(await f.host.prompt("{{include:body.md}}"), "First");

  await f.snippet("body.md", "Second");
  let release = () => {};
  lookup.held = new Promise<void>((resolve) => {
    release = resolve;
  });
  assert.equal(await f.host.prompt("{{include:body.md}}"), "First");
  assert.deepEqual(f.host.notices, [
    {
      variant: "error",
      message:
        "Prompt files took more than 1 seconds to read, so the snippets that loaded last are still used. The read is still running: its result is used as soon as it finishes, and no new read starts until then.",
    },
  ]);

  // The read that was still running is used as soon as it finishes, without
  // a prompt, and the next prompt reads the files afresh.
  lookup.held = undefined;
  release();
  await until(
    () => f.host.systems().review === "Second",
    "the late read is used",
  );
  await f.snippet("body.md", "Third");
  assert.equal(await f.host.prompt("{{include:body.md}}"), "Third");
  assert.equal(f.host.systems().review, "Third");
  assert.deepEqual(await f.host.status(), { notices: [], problems: [] });
});

test("prompt files that are never read hold only the first prompt", async (t) => {
  const f = await fixture(t, { refreshTimeoutMs: 1000 });
  await f.snippet("body.md", "First");
  const lookup = denyProjectLookup(t, f.project);
  lookup.denied = false;
  await f.start();
  let release = () => {};
  lookup.held = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  assert.equal(await f.host.prompt("{{include:body.md}}"), "First");
  assert.equal(f.host.notices.length, 1);

  const before = performance.now();
  assert.equal(await f.host.prompt("{{include:body.md}}"), "First");
  await f.host.status();
  assert.ok(
    performance.now() - before < 700,
    "a read a check gave up on is not waited for again",
  );
  // The standing notice is the same one, so it is not sent again.
  assert.equal(f.host.notices.length, 1);
  assert.match(
    (await f.host.status()).notices[0].message,
    /^Prompt files took more than 1 seconds to read, .* no new read starts until then\.$/,
  );
});

test("placeholders and shell syntax inside a snippet are sent as written", async (t) => {
  const f = await fixture(t);
  // The host substitutes a command's arguments and runs its shell syntax
  // before the prompt reaches the plugin, so only the template itself has
  // them replaced; whatever a snippet holds arrives after that step.
  await f.snippet("scope.md", "Scope: $ARGUMENTS, $1 and !`git status`");
  await f.snippet("one.md", "Reviewer one");
  await f.start();
  assert.equal(
    await f.host.prompt("Review the diff. {{include:scope.md}}"),
    "Review the diff. Scope: $ARGUMENTS, $1 and !`git status`",
  );
  // An argument substituted into a marker selects the snippet.
  assert.equal(await f.host.prompt("{{include:one.md}}"), "Reviewer one");
  assert.deepEqual(f.host.notices, []);
});
