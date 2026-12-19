import { afterEach, expect, test } from "bun:test";

import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { obj } from "@earendil-works/pi-schema";

import { clockModule } from "../modules/clock/index.ts";
import { giteaModule } from "../modules/gitea/index.ts";
import { memoModule } from "../modules/memo/index.ts";
import { reminderModule } from "../modules/reminder/index.ts";
import { settingsToolsModule } from "../modules/settings-tools/index.ts";
import { webModule } from "../modules/web/index.ts";
import { fauxSetup, tempDirPerTest } from "../testing/testing.ts";
import { loadCoreConfig } from "./config.ts";
import type { SettingSpec } from "./conversation-settings/index.ts";
import type { Module } from "./module.ts";
import { type Core, openCore, type OpenCoreOptions } from "./open.ts";
import { entry } from "./prompts.ts";
import type { Change } from "./settings/change-log.ts";

const { faux, models, model } = fauxSetup();
const dir = tempDirPerTest("open-");
let core: Core | undefined;

afterEach(async () => {
  await core?.close();
  core = undefined;
});

const env = { LLM_BASE_URL: "http://localhost/v1", LLM_API_KEY: "key" };

/** The core on a fresh directory with the scripted model; `modules` is what the application chose. */
function open(modules: readonly Module[], extra: Partial<OpenCoreOptions> = {}) {
  return openCore({
    config: loadCoreConfig(dir(), env),
    version: "1.2.3",
    logDir: `${dir()}/logs`,
    modules,
    llm: { models, model },
    service: { settings: { retry: { enabled: false } } },
    ...extra,
  });
}

/** The tools a request announced; a transcript carries them on its system entries. */
const offeredTools = (request: TranscriptContext | undefined): string[] =>
  (request?.messages ?? []).flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []).map((tool) => tool.name) : []));

/** Ask once in `key` and return the tools the request offered. */
async function toolsFor(opened: Core, key: string, options: { shared?: boolean } = {}): Promise<string[]> {
  let seen: TranscriptContext | undefined;
  faux.setResponses([
    (transcript) => {
      seen = transcript;
      return fauxAssistantMessage("ok");
    },
  ]);
  await (
    await opened.agent.send(key, "hi", "r1", options)
  ).answer;
  return offeredTools(seen);
}

// A gitea module is listed to give the settings tools something to configure; it makes no request here.
const gitea = () => giteaModule({ url: "http://127.0.0.1:9", token: "unused" });
const everything = () => [clockModule(), reminderModule(), webModule(), memoModule(), settingsToolsModule(), gitea()];

test("the modules an application lists are the tools its conversations have; the ones it leaves out are not there", async () => {
  core = await open([clockModule(), reminderModule()]);
  const tools = await toolsFor(core, "private");
  expect(tools.sort()).toEqual(["app_status", "cancel_reminder", "current_time", "list_reminders", "set_reminder"]);
});

test("with no module the conversation has no tools, and the service says so", async () => {
  core = await open([]);
  expect(await toolsFor(core, "private")).toEqual([]);
});

test("a shared conversation has the modules' shared tools and the privileged ones, and nothing a module did not declare", async () => {
  core = await open(everything());
  const tools = await toolsFor(core, "group", { shared: true });
  expect(tools.sort()).toEqual(
    [
      "app_status",
      "cancel_reminder",
      "clear_setting",
      "current_time",
      "delete_memo",
      "get_memo",
      "gitea_issue_create",
      "gitea_issue_list",
      "gitea_issue_get",
      "gitea_issue_comment_create",
      "gitea_issue_edit",
      "list_memos",
      "list_reminders",
      "list_settings",
      "set_memo",
      "set_reminder",
      "set_setting",
      "web_fetch",
    ].sort(),
  );
});

test("a private conversation keeps every tool but the ones deferred to shared conversations", async () => {
  core = await open(everything());
  const tools = await toolsFor(core, "private");
  expect(tools).toContain("web_fetch");
  expect(tools).toContain("set_reminder");
  expect(tools).not.toContain("set_memo");
  expect(tools).not.toContain("list_settings");
});

test("a module's own table and settings are opened before the first request, in the same database as the channels'", async () => {
  core = await open(everything());
  expect(core.settings).toBeDefined();
  expect(await core.records.health()).toEqual({ ok: true });
});

test("a setting a module registered is set and read through the core, for a channel that does not go through the model", async () => {
  const greeting: SettingSpec = {
    name: "test.greeting",
    summary: "A greeting.",
    format: "text",
    check: (input) => ({ ok: true, value: input }),
    decode: (stored) => stored,
  };
  const owner: Module = { name: "owner", prepare: async () => [greeting], contribute: () => ({}) };
  core = await open([owner]);
  expect((await core.conversationSettings.set("feishu:g1", "test.greeting", "hello", "ou_1")).result).toBe("saved");
  expect(await core.conversationSettings.get("feishu:g1", greeting)).toBe("hello");
  expect(await core.conversationSettings.get("feishu:g2", greeting)).toBeUndefined();
  expect((await core.conversationSettings.set("feishu:g1", "test.other", "x", "ou_1")).result).toBe("unknown_setting");
});

test("the texts of the modules and of the application are one catalog the console edits; the application replaces a default text", async () => {
  core = await open([clockModule(), memoModule()], {
    prompts: { entries: { "welcome.test": entry("Hello", "测试渠道的欢迎语", "next-send") }, replace: { "system.preamble": "You are the test persona." } },
  });
  const ids = core.settings.listPrompts().map((view) => view.id);
  expect(ids).toContain("welcome.test");
  expect(ids).toContain("tool.current_time.description");
  expect(ids).toContain("tool.set_memo.description");
  // A module that is not opened brings none of its texts.
  expect(ids).not.toContain("tool.set_reminder.description");
  expect(core.prompts.get("welcome.test")).toBe("Hello");
  expect(core.prompts.get("system.preamble")).toBe("You are the test persona.");
  const view = await core.settings.setPrompt("welcome.test", "Hi there", 0);
  expect(view).toMatchObject({ text: "Hi there", edited: true });
  expect(core.prompts.get("welcome.test")).toBe("Hi there");
});

test("two modules that define the same text do not open together", async () => {
  const twice: Module = { name: "twice", prompts: { "tool.current_time.description": entry("x", "y", "extension-install") }, contribute: () => ({}) };
  await expect(open([clockModule(), twice])).rejects.toThrow("tool.current_time.description");
});

test("a module that fails to prepare leaves nothing open", async () => {
  const broken: Module = {
    name: "broken",
    prepare: async () => {
      throw new Error("no table");
    },
    contribute: () => ({}),
  };
  await expect(open([broken])).rejects.toThrow("no table");
  // The records were closed: the same files open again.
  core = await open([clockModule()]);
  expect(await core.records.health()).toEqual({ ok: true });
});

test("the application version and start time reach the modules", async () => {
  core = await open([clockModule()], { now: () => new Date("2026-10-20T01:00:00Z") });
  let answer = "";
  faux.setResponses([
    () => fauxAssistantMessage([{ type: "toolCall", id: "t1", name: "app_status", arguments: {} }], { stopReason: "toolUse" }),
    (transcript) => {
      const result = transcript.messages.findLast((message) => message.role === "toolResult");
      answer = result?.content.map((part) => (part.type === "text" ? part.text : "")).join("") ?? "";
      return fauxAssistantMessage("done");
    },
  ]);
  await (
    await core.agent.send("k", "status", "r1")
  ).answer;
  expect(answer).toContain("1.2.3");
});

test("an application that keeps the history of changes in its business database gets the open records to make its log from", async () => {
  const kept: Change[] = [];
  let given: unknown;
  core = await open([clockModule()], {
    changes: (records) => {
      given = records;
      return { record: async (change) => void kept.push({ seq: kept.length + 1, ...change }), page: async () => ({ items: [...kept].reverse() }) };
    },
  });
  expect(given).toBe(core.records);
  await core.settings.recordAction("chan:1", "reset");
  expect(kept.map((change) => [change.area, change.target])).toEqual([["conversation", "chan:1"]]);
  expect((await core.settings.changes()).items).toHaveLength(1);
});

test("the extra models of the gateway are the catalog of setModel, and a model outside it is refused", async () => {
  core = await openCore({
    config: loadCoreConfig(dir(), { ...env, PI_DURABLE_MODEL: "base" }),
    version: "1.2.3",
    logDir: `${dir()}/logs`,
    extraModels: [{ id: "big", contextWindow: 1_000_000 }],
    service: { settings: { retry: { enabled: false } } },
  });
  expect(core.agent.models().map((entry) => entry.modelId)).toEqual(["base", "big"]);
  expect(await core.agent.setModel("gateway:1", { provider: core.agent.models()[1]?.provider ?? "", modelId: "big" })).toBe("saved");
  expect((await core.agent.modelOf("gateway:1")).modelId).toBe("big");
  expect(await core.agent.setModel("gateway:1", { provider: "faux", modelId: "base" })).toBe("unknown_model");
});

test("forgetting a key clears it everywhere the core keeps it, leaves other keys alone, and can be repeated", async () => {
  const note: SettingSpec<string> = {
    name: "test.note",
    summary: "A note",
    format: "text",
    check: (input) => ({ ok: true, value: input }),
    decode: (stored) => stored,
  };
  const noteModule: Module = { name: "note", contribute: () => ({}), prepare: async () => [note as SettingSpec<unknown>] };
  core = await open([memoModule(), noteModule]);
  const opened = core;
  // Calls a memo tool in the key's shared conversation and gives the code of its result.
  const memoCode = async (key: string, tool: string, args: Record<string, string>, requestId: string) => {
    let code: string | undefined;
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" }),
      (transcript) => {
        const result = transcript.messages.findLast((message) => message.role === "toolResult");
        code = (result?.details as { code?: string } | undefined)?.code;
        return fauxAssistantMessage("done");
      },
    ]);
    await (
      await opened.agent.send(key, "memo", requestId, { shared: true })
    ).answer;
    return code;
  };
  for (const key of ["room:A", "room:B"]) {
    expect(await memoCode(key, "set_memo", { name: "plan", body: "body" }, "r1")).toBe("saved");
    await opened.conversationSettings.set(key, "test.note", "kept?", "test");
  }
  await opened.agent.delivered("room:A", "r1");
  await opened.agent.delivered("room:B", "r1");
  expect((await opened.insights.conversations()).items.map((item) => item.key).sort()).toEqual(["room:A", "room:B"]);
  const spentBefore = (await opened.insights.usage({}, { key: "room:A" })).total.totalTokens;

  await opened.forget("room:A");
  await opened.forget("room:A");

  expect(await opened.agent.history("room:A", 10)).toEqual([]);
  expect(await opened.conversationSettings.get("room:A", note)).toBeUndefined();
  expect((await opened.insights.conversations()).items.map((item) => item.key)).toEqual(["room:B"]);
  expect(await opened.conversationSettings.get("room:B", note)).toBe("kept?");
  expect(await memoCode("room:B", "get_memo", { name: "plan" }, "r2")).toBe("read");
  // What was spent stays spent.
  expect((await opened.insights.usage({}, { key: "room:A" })).total.totalTokens).toBe(spentBefore);
  // A memo asked for under the key finds nothing: this starts a new conversation, so it comes last.
  expect(await memoCode("room:A", "get_memo", { name: "plan" }, "r2")).toBe("missing");
});

test("an image processor fits tool-returned images before they enter the transcript", async () => {
  const seen: { bytes: number; mimeType: string }[] = [];
  const processor: ImageProcessor = {
    async prepare(bytes, mimeType) {
      seen.push({ bytes: bytes.length, mimeType });
      return { data: Buffer.from("fitted").toString("base64"), mimeType: "image/jpeg", convertedFrom: "image/png" };
    },
  };
  const showImage = defineTool({
    name: "show_image",
    description: "Return an image",
    parameters: obj({}, { open: true }),
    replay: "safe",
    execute: async () => ({ output: [{ type: "image", data: Buffer.from("raw-png").toString("base64"), mimeType: "image/png" }] }),
  });
  const imageModule: Module = {
    name: "images-test",
    toolSpecs: [{ name: "show_image", scope: "everywhere", access: "anyone" }],
    contribute: () => ({ tools: [showImage] }),
  };

  core = await open([imageModule], { images: processor });
  let toolResult: TranscriptContext["messages"][number] | undefined;
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("show_image", {})], { stopReason: "toolUse" }),
    (transcript) => {
      toolResult = transcript.messages.findLast((message) => message.role === "toolResult");
      return fauxAssistantMessage("saw it");
    },
  ]);

  expect(await (await core.agent.send("vision:1", "look", "r1")).answer).toBe("saw it");
  expect(seen).toEqual([{ bytes: 7, mimeType: "image/png" }]);
  expect(toolResult?.role).toBe("toolResult");
  if (toolResult?.role === "toolResult") {
    const img = toolResult.content.find((part) => part.type === "image");
    expect(img).toEqual({ type: "image", data: Buffer.from("fitted").toString("base64"), mimeType: "image/jpeg" });
  }
});
