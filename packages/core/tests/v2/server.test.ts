import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { opencode } from "../../src/host.ts";
import {
  PLACEMENT_ATTEMPTS,
  PLACEMENT_WINDOW_MS,
  createServer,
} from "../../src/v2/server.ts";
import { type FakeServerOptions, fakeServer, until } from "./fake-server.ts";

async function fixture(
  t: TestContext,
  options: Partial<FakeServerOptions> & { start?: boolean } = {},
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
    loadSkill: (id: string, content: string) =>
      host.skills.add((editor) => {
        editor.add({ id, name: id, content });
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

test("an include that fails in a prompt is left out and reported to the TUI", async (t) => {
  const f = await fixture(t);
  await f.start();
  assert.equal(
    await f.host.prompt("Review this. {{include:missing.md}}"),
    "Review this. ",
  );
  assert.equal(f.host.notices.length, 1);
  assert.equal(f.host.notices[0].variant, "warning");
  assert.match(
    f.host.notices[0].message,
    /^Some includes were not expanded in the submitted prompt\. Prompt "missing\.md" does not exist/,
  );
  // The problem belongs to that prompt, so it is not a standing notice.
  assert.deepEqual((await f.host.status()).notices, []);
});

test("a prompt that its includes would leave empty keeps its text", async (t) => {
  const f = await fixture(t);
  await f.start();
  assert.equal(
    await f.host.prompt("{{include:missing.md}}"),
    "{{include:missing.md}}",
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
  const lstat = fs.lstat;
  const lookup = { denied: true };
  t.mock.method(fs, "lstat", async (...args: Parameters<typeof lstat>) => {
    if (lookup.denied && args[0] === directory) {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    return lstat(...args);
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
        'Another plugin changes agent prompts after Prompt Composer, so includes were not expanded in "review".',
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
    /^Another plugin changes skills after Prompt Composer/,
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
    /^\[prompt-composer\] Notices are only logged here because they cannot be sent to the TUI\. RPC is not available\.$/,
  );
  assert.ok(
    f.logs.some((line) =>
      line.includes('agent "review": Prompt "missing.md" does not exist'),
    ),
  );
});

test("the log lists every problem while the notice names the first", async (t) => {
  const f = await fixture(t);
  await f.start();
  f.loadAgent("review", "Review. {{include:a.md}} {{include:b.md}}");
  await until(() => f.host.notices.length === 1, "the problem is sent");
  assert.match(f.host.notices[0].message, /See the OpenCode log for 1 more\.$/);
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
    ["Second one", "Second two", { notices: [] }],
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
