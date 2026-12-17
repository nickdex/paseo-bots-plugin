import { test } from "node:test";
import assert from "node:assert/strict";
import { mockObsidianCli } from "./fixtures/obsidian-cli.mjs";
import { connectObsidian, obsidianProvider, readObsidian, writeObsidian } from "../server/connect-obsidian.ts";
import { connectApps, connectRpc } from "../shared/connect.ts";

test("Connect accepts a keyless request and rejects legacy secrets", () => {
  const request = { action: "connect-obsidian" };
  assert.deepEqual(connectRpc.input.parse(request), request);
  assert.equal(connectRpc.input.safeParse({ ...request, key: "secret" }).success, false);
});

test("CLI refuses disabled, ambiguous and misrouted vaults", async (t) => {
  const install = await mockObsidianCli(t);
  const signal = new AbortController().signal;
  await install("disabled");
  await assert.rejects(connectObsidian(signal), /OBSIDIAN_CLI_DISABLED/);
  await install("many");
  await assert.rejects(connectObsidian(signal), /OBSIDIAN_VAULT/);
  await install();
  const credential = await connectObsidian(signal);
  assert.equal(credential.account, "Demo");
  await install("wrong");
  await assert.rejects(writeObsidian(credential, { operation: "create", path: "Demo.md", markdown: "draft" }, signal),
    /OBSIDIAN_CONNECTION_CHANGED/);
  await assert.rejects(readObsidian(credential, "Demo.md", signal), /OBSIDIAN_CONNECTION_CHANGED/);
  await assert.rejects(connectObsidian(AbortSignal.abort()), { name: "AbortError" });
});

test("CLI preserves exact Markdown and checks the reviewed content inside process", async (t) => {
  const install = await mockObsidianCli(t);
  const signal = new AbortController().signal;
  const credential = await connectObsidian(signal);
  for (const path of ["../private.md", ".obsidian/config.md", "a.js"]) {
    await assert.rejects(readObsidian(credential, path, signal), /OBSIDIAN_PATH/);
  }
  const path = "项目 笔记/日志.md";
  const markdown = "# 中文 Command line interface is not enabled.\r\n\t`a`\\n'\");throw Error();//\n${x} 🙂\n";
  const write = change => writeObsidian(credential, { path, markdown, ...change }, signal);
  assert.equal(await write({ operation: "create" }), "done");
  assert.equal(await write({ operation: "create" }), "conflict");
  const note = await readObsidian(credential, path, signal);
  assert.equal(note.markdown, markdown);
  const matches = await obsidianProvider.read(connectApps.obsidian, credential, "search_obsidian_notes", { query: "中文" }, { root: "", signal });
  assert.deepEqual(matches.map(item => item.filename), [path]);
  await install("race");
  assert.equal(await write({ operation: "replace", version: note.version }), "conflict");
  await install();
  const edited = await readObsidian(credential, path, signal);
  assert.equal(edited.markdown, "edited");
  assert.equal(await write({ operation: "append", version: edited.version }), "done");
  assert.equal(await write({ operation: "replace", version: edited.version }), "conflict");
  const appended = await readObsidian(credential, path, signal);
  assert.equal(appended.markdown, "edited" + markdown);
  await install("lost");
  assert.equal(await write({ operation: "replace", version: appended.version }), "unknown");
  await install();
  assert.equal((await readObsidian(credential, path, signal)).markdown, markdown);
});

test("same paths in selected vaults stay distinct and search labels each result", async (t) => {
  const install = await mockObsidianCli(t);
  await install("many");
  const signal = new AbortController().signal;
  const choices = await connectObsidian(signal).catch(error => error.vaults);
  const credential = await connectObsidian(signal, choices.map(v => v.id));
  const path = "Example.md";
  await assert.rejects(readObsidian(credential, path, signal), /VAULT/);
  assert.equal(await writeObsidian(credential, { operation: "create", vault: "Other", path, markdown: "Example 2" }, signal), "done");
  assert.equal((await readObsidian(credential, path, signal, "Demo")).markdown, "Example text");
  assert.equal((await readObsidian(credential, path, signal, "Other")).markdown, "Example 2");
  const hits = await obsidianProvider.read(connectApps.obsidian, credential, "search_obsidian_notes", { query: "Example" }, { root: "", signal });
  assert.deepEqual(hits.map(hit => hit.vault), ["Demo", "Other"]);
});
