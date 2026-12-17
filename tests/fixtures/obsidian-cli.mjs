import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

export async function mockObsidianCli(t) {
  const dir = await mkdtemp(join(tmpdir(), "demo-cli-"));
  await writeFile(join(dir, "notes.json"), JSON.stringify({ "Example.md": "Example text", ".hidden.md": "Example text" }));
  const original = process.env.PATH;
  process.env.PATH = dir + delimiter + original;
  t.after(async () => {
    process.env.PATH = original;
    await rm(dir, { recursive: true, force: true });
  });
  const install = (mode = "") => writeFile(join(dir, "obsidian"), `#!/usr/bin/env node
const fs = require("node:fs");
const mode = ${JSON.stringify(mode)};
const args = process.argv.slice(2);
if (mode === "disabled") {
  console.error("Command line interface is not enabled.");
  process.exit(1);
}
if (args[0] === "vaults") {
  console.log("Demo\\t/demo/Demo" + (mode === "many" ? "\\nOther\\t/demo/Other" : ""));
  process.exit();
}
const name = args[0].slice(6);
const file = __dirname + (name === "Demo" ? "/notes.json" : "/other.json");
const notes = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
const vault = {
  getName: () => name,
  adapter: { getBasePath: () => "/demo/" + name, exists: async path => Object.hasOwn(notes, path) },
  getFileByPath: path => Object.hasOwn(notes, path) ? { path } : null,
  getMarkdownFiles: () => Object.keys(notes).map(path => ({ path })),
  read: async f => notes[f.path],
  create: async (path, text) => {
    if (Object.hasOwn(notes, path)) throw Error();
    notes[path] = text;
  },
  process: async (f, update) => {
    notes[f.path] = update(mode === "race" ? "edited" : notes[f.path]);
  }
};
global.app = { vault, appId: mode === "wrong" ? "wrong" : name.toLowerCase() };
if (args.at(-2) !== "eval" || !args.at(-1).startsWith("code=")) process.exit(2);
Promise.resolve(eval(args.at(-1).slice(5))).then(value => {
  fs.writeFileSync(file, JSON.stringify(notes));
  if (mode !== "lost") console.log("=> " + value);
});
`, { mode: 0o755 });
  await install();
  return install;
}
