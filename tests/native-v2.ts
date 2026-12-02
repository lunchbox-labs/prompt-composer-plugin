import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { nativeHost } from "./hosts.ts";
import { resolveNativeVersion, verifyNativeVersion } from "./native-host.ts";

const execute = promisify(execFile);
const npm = process.env.npm_execpath;
assert.ok(npm !== undefined, "Run native tests through npm");
const host = nativeHost();
assert.equal(host.pluginApi, 2);
const product = host.profile.name;
const configDirectory = host.projectDirectory;
const password = "native-test-only";

test(
  `${product}: a plugin loaded from its packed package composes agents and skills and reads edited snippets without a restart`,
  { timeout: 600_000 },
  async (t) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "prompt-native-")),
    );
    let stopHost = async () => {};
    t.after(async () => {
      await stopHost();
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    });
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (
        [
          "path",
          "systemroot",
          "windir",
          "comspec",
          "pathext",
          "programdata",
          "https_proxy",
          "http_proxy",
          "ssl_cert_file",
          "node_extra_ca_certs",
        ].includes(key.toLowerCase())
      ) {
        env[key] = value;
      }
    }
    Object.assign(env, {
      HOME: join(root, "home"),
      USERPROFILE: join(root, "home"),
      npm_config_cache: join(root, "npm-cache"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
      XDG_CACHE_HOME: join(root, "cache"),
      [`${host.envPrefix}_TEST_HOME`]: join(root, "home"),
      [`${host.envPrefix}_DB`]: join(root, "db.sqlite"),
      [`${host.envPrefix}_PASSWORD`]: password,
      [`${host.envPrefix}_DISABLE_MODELS_FETCH`]: "1",
      [`${host.envPrefix}_DISABLE_FILEWATCHER`]: "true",
      ...host.extraEnv,
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
    });
    await mkdir(join(root, "home"), { recursive: true });
    const installEnv = {
      ...process.env,
      HOME: env.HOME,
      USERPROFILE: env.USERPROFILE,
      npm_config_cache: env.npm_config_cache,
    };
    const testSupport = JSON.parse(await readFile(host.support, "utf8")) as {
      range: string;
      floor: string;
    };
    const range = testSupport.range;
    verifyNativeVersion(product, testSupport.floor, range);
    const lane = process.env[host.versionVariable];
    const version = await resolveNativeVersion({
      product,
      cliPackage: host.cliPackage,
      npm,
      range,
      cache: join(root, "metadata-cache"),
      env: installEnv,
      signal: t.signal,
      requested: lane === "floor" ? testSupport.floor : lane,
    });
    t.diagnostic(
      `Native ${product} ${version}; tested ${product} range=${range}; lane=${lane ?? "latest-compatible"}`,
    );
    const name = host.platformPackage(process.platform);
    // Install the exact platform artifact into a fresh prefix. A missing
    // artifact is a failure; never fall back to an older host.
    await execute(
      process.execPath,
      [
        npm,
        "install",
        "--prefix",
        join(root, "host"),
        "--no-audit",
        "--no-fund",
        `${name}@${version}`,
      ],
      { env: installEnv, timeout: 120_000, signal: t.signal },
    );
    const binary = join(
      root,
      "host/node_modules",
      name,
      "bin",
      process.platform === "win32" ? `${host.binary}.exe` : host.binary,
    );
    const reported = (
      await execute(binary, ["--version"], {
        env,
        timeout: 30_000,
        signal: t.signal,
      })
    ).stdout.trim();
    // OpenCode 2 prints its name before the version, as in "opencode v2.4.3".
    const actual = /^opencode v(\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)$/.exec(
      reported,
    )?.[1];
    assert.ok(
      actual !== undefined,
      `${product} --version printed no version: ${JSON.stringify(reported)}`,
    );
    verifyNativeVersion(product, version, range, actual);

    const packed = await execute(
      process.execPath,
      [
        npm,
        "pack",
        "--workspace",
        host.workspace,
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        root,
      ],
      { cwd: resolve("."), env: installEnv, timeout: 60_000, signal: t.signal },
    );
    const [{ filename }] = JSON.parse(packed.stdout) as { filename: string }[];
    const install = join(root, "installed");
    await execute(
      process.execPath,
      [
        npm,
        "install",
        "--prefix",
        install,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        join(root, filename),
      ],
      { env: installEnv, timeout: 120_000, signal: t.signal },
    );
    // The host loads a local plugin from its package directory.
    const plugin = join(install, "node_modules", host.packageName);

    const project = join(root, "project");
    const shared = join(root, "config", host.profile.globalDirectory);
    for (const path of [
      join(project, configDirectory, "prompts/review"),
      join(project, configDirectory, "agents"),
      join(project, configDirectory, "skills/evidence"),
      join(project, configDirectory, "commands"),
      join(shared, "prompts/review"),
    ]) {
      await mkdir(path, { recursive: true });
    }
    await writeFile(join(shared, "prompts/review/body.md"), "Shared");
    await writeFile(join(shared, "prompts/review/global.md"), "Global only");
    const bodyPath = join(project, configDirectory, "prompts/review/body.md");
    await writeFile(bodyPath, "Project {{include:review/nested.txt}}");
    await writeFile(
      join(project, configDirectory, "prompts/review/nested.txt"),
      "evidence",
    );
    await writeFile(
      join(project, configDirectory, "agents/review.md"),
      "---\ndescription: Review changes\nmode: primary\n---\nUse evidence.\n\nReview {{include:review/body.md}}\n\n{{include:review/global.md}}\n{{include?:personal/review.md}}",
    );
    await writeFile(
      join(project, configDirectory, "agents/literal.md"),
      "---\ndescription: Literal marker\nmode: subagent\n---\nWrite \\{{include:review/body.md}} to include it.",
    );
    await writeFile(
      join(project, configDirectory, "skills/evidence/SKILL.md"),
      "---\nname: evidence\ndescription: Evidence checklist\n---\nSkill {{include:review/body.md}}",
    );
    await writeFile(
      join(project, configDirectory, "commands/check.md"),
      "---\ndescription: Check something\n---\nCheck {{include:review/nested.txt}} for $ARGUMENTS",
    );
    await writeFile(
      join(shared, host.configFile),
      JSON.stringify({ plugins: [plugin], ...host.extraConfig }),
    );

    let logs = "";
    t.signal.throwIfAborted();
    const child = spawn(
      binary,
      ["serve", "--hostname", "127.0.0.1", "--port", "0"],
      {
        cwd: project,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      },
    );
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      logs += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      logs += chunk.toString();
    });
    stopHost = async () => {
      if (
        child.pid !== undefined &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        const exited = once(child, "exit");
        if (process.platform === "win32") {
          await execute("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            timeout: 10_000,
          }).catch(() => undefined);
        } else {
          try {
            process.kill(-child.pid, "SIGTERM");
          } catch {
            /* Already stopped. */
          }
        }
        await Promise.race([
          exited,
          setTimeout(5000, undefined, { ref: false }),
        ]);
      }
    };
    let url: string | undefined;
    for (let n = 0; n < 600 && url === undefined; n++) {
      t.signal.throwIfAborted();
      url = /server listening on (https?:\/\/\S+)/.exec(output)?.[1];
      if (url === undefined) {
        if (child.exitCode !== null) {
          throw new Error(`${product} exited: ${logs}`);
        }
        await setTimeout(100);
      }
    }
    assert.ok(url !== undefined, `${product} did not start: ${logs}`);
    const base = url.replace(/\/$/, "");

    async function api(path: string, body?: unknown): Promise<unknown> {
      const response = await fetch(
        `${base}${path}?${new URLSearchParams({ "location[directory]": project })}`,
        {
          method: body === undefined ? "GET" : "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.any([t.signal, AbortSignal.timeout(60_000)]),
        },
      ).catch((error: unknown) => {
        throw new Error(`Native request ${path} failed.\n${logs}`, {
          cause: error,
        });
      });
      assert.ok(
        response.ok,
        `${path}: ${await response.clone().text()}\n${logs}`,
      );
      return response.status === 204 ? undefined : response.json();
    }
    const agents = async () =>
      Object.fromEntries(
        (
          (await api("/api/agent")) as {
            data: { id: string; system?: string }[];
          }
        ).data.map((agent) => [agent.id, agent.system]),
      );
    const skills = async () =>
      Object.fromEntries(
        (
          (await api("/api/skill")) as {
            data: { id: string; content: string }[];
          }
        ).data.map((skill) => [skill.id, skill.content.trim()]),
      );
    const status = async () =>
      (
        (await api("/api/rpc/prompt-composer/status", { input: {} })) as {
          output: {
            notices: { variant: string; message: string }[];
            problems: string[];
            prompt?: { at: number; problems: string[] };
          };
        }
      ).output;
    const session = async () =>
      (
        (await api("/api/session", { location: { directory: project } })) as {
          data: { id: string };
        }
      ).data.id;
    /**
     * Admits a prompt without starting the agent, so no model is needed, and
     * returns the text the session received.
     */
    const admitted = async (sessionID: string, text: string) =>
      (
        (await api(`/api/session/${sessionID}/prompt`, {
          text,
          resume: false,
        })) as { data: { payload: { text: string } } }
      ).data.payload.text;
    /** The user messages of a session, delivered or still waiting in its inbox. */
    const submitted = async (sessionID: string) => [
      ...(
        (await api(`/api/session/${sessionID}/inbox`)) as {
          data: { type: string; payload?: { text?: string } }[];
        }
      ).data.flatMap((item) =>
        item.type === "user" && item.payload?.text !== undefined
          ? [item.payload.text]
          : [],
      ),
      ...(
        (await api(`/api/session/${sessionID}/message`)) as {
          data: { type: string; text?: string }[];
        }
      ).data.flatMap((message) =>
        message.type === "user" && message.text !== undefined
          ? [message.text]
          : [],
      ),
    ];
    /** The plugin moves its transforms behind the host's own after it loads. */
    async function eventually<Value>(
      read: () => Promise<Value>,
      settled: (value: Value) => boolean,
      description: string,
    ): Promise<Value> {
      let value = await read();
      for (let n = 0; n < 100 && !settled(value); n++) {
        t.signal.throwIfAborted();
        await setTimeout(100);
        value = await read();
      }
      assert.ok(
        settled(value),
        `${description}: ${JSON.stringify(value)}\n${logs}`,
      );
      return value;
    }

    const composed = await eventually(
      agents,
      (current) => current.review?.includes("{{include") === false,
      "The review agent was not composed",
    );
    assert.equal(
      composed.review,
      "Use evidence.\n\nReview Project evidence\n\nGlobal only\n",
    );
    assert.equal(
      composed.literal,
      "Write {{include:review/body.md}} to include it.",
    );
    const loadedSkills = await eventually(
      skills,
      (current) =>
        "evidence" in current && !current.evidence.includes("{{include"),
      "The evidence skill was not composed",
    );
    assert.equal(loadedSkills.evidence, "Skill Project evidence");
    assert.deepEqual(await status(), { notices: [], problems: [] });

    // Submitted prompts pass the plugin's prompt hook when they are admitted.
    const typed = await session();
    assert.equal(
      await admitted(typed, "Typed {{include:review/nested.txt}} here"),
      "Typed evidence here",
    );
    assert.equal(
      await admitted(typed, "Send \\{{include:review/nested.txt}} as written"),
      "Send {{include:review/nested.txt}} as written",
    );
    assert.equal(
      await admitted(typed, "Keep {{include:review/absent.md}} here"),
      "Keep {{include:review/absent.md}} here",
    );
    assert.deepEqual(await submitted(typed), [
      "Typed evidence here",
      "Send {{include:review/nested.txt}} as written",
      "Keep {{include:review/absent.md}} here",
    ]);
    const afterPrompts = await status();
    assert.deepEqual(afterPrompts.notices, []);
    assert.equal(afterPrompts.prompt?.problems.length, 1, logs);
    assert.match(
      afterPrompts.prompt.problems[0],
      /^Prompt "review\/absent\.md" does not exist .* The marker was left as written\.$/,
    );
    // Attachment mentions after an expanded include still name their text.
    const mentioning =
      "See {{include:review/nested.txt}} in @note.txt with @review";
    const mention = (text: string) => ({
      start: mentioning.indexOf(text),
      end: mentioning.indexOf(text) + text.length,
      text,
    });
    const mentioned = (
      (await api(`/api/session/${await session()}/prompt`, {
        text: mentioning,
        files: [
          {
            uri: `data:text/plain;base64,${Buffer.from("A note.\n").toString("base64")}`,
            name: "note.txt",
            mention: mention("@note.txt"),
          },
        ],
        agents: [{ name: "review", mention: mention("@review") }],
        resume: false,
      })) as {
        data: {
          payload: {
            text: string;
            files?: { mention?: { start: number; end: number } }[];
            agents?: { mention?: { start: number; end: number } }[];
          };
        };
      }
    ).data.payload;
    assert.equal(mentioned.text, "See evidence in @note.txt with @review");
    for (const [attachment, text] of [
      [mentioned.files?.[0], "@note.txt"],
      [mentioned.agents?.[0], "@review"],
    ] as const) {
      assert.equal(
        mentioned.text.slice(
          attachment?.mention?.start,
          attachment?.mention?.end,
        ),
        text,
        JSON.stringify(mentioned),
      );
    }
    // A command substitutes its arguments, then submits its template as a
    // prompt. It starts the agent, which stops for want of a model; the
    // message it received is stored either way.
    const commanded = await session();
    await api(`/api/session/${commanded}/command`, {
      name: "check",
      text: "the diff",
    });
    assert.deepEqual(
      await eventually(
        () => submitted(commanded),
        (texts) => texts.length > 0,
        "The command's prompt was not admitted",
      ),
      ["Check evidence for the diff"],
    );

    // The status call reads prompt files again, as a submitted prompt does.
    await writeFile(bodyPath, "Edited");
    assert.deepEqual((await status()).notices, []);
    assert.equal(
      (await agents()).review,
      "Use evidence.\n\nReview Edited\n\nGlobal only\n",
    );
    assert.equal((await skills()).evidence, "Skill Edited");
    assert.equal(
      (await agents()).literal,
      "Write {{include:review/body.md}} to include it.",
    );

    await rm(join(shared, "prompts/review/global.md"));
    const { notices } = await status();
    assert.equal(notices.length, 1, JSON.stringify(notices));
    assert.equal(notices[0].variant, "warning");
    assert.match(
      notices[0].message,
      /^Some includes were not expanded in agent "review"\. Prompt "review\/global\.md" does not exist/,
    );
    assert.equal(
      (await agents()).review,
      "Use evidence.\n\nReview Edited\n\n\n",
    );
  },
);
