#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, linkSync, readFileSync, readdirSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";

const root = process.env.PASEO_BOTS_MINUTES_REPLAY_DIR;
if (!root || !root.startsWith("/")) throw new Error("Set PASEO_BOTS_MINUTES_REPLAY_DIR to an isolated fixture directory");
const [command, ...args] = process.argv.slice(2);
const record = join(root, "recording.json");
const controls = join(root, "controls.json");
const events = join(root, "events.json");
const rotation = join(root, "rotation");
function read(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}
function write(file, data) {
  const tmp = file + "." + process.pid;
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, file);
}
const flags = read(controls, {});
const status = read(record, { active: false, pid: null, jsonl_path: null });
const all = read(events, []);
function output(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

if (command === "--version") {
  console.log("minutes 0.43.1 (simulation)");
} else if (args.includes("--help")) {
  console.log(command === "events" ? "--since-seq" : "--status");
} else if (command === "status") {
  const recording = status.source === "recording-sidecar";
  output({ recording: recording || !!flags.busy, pid: recording ? status.pid : null, live_transcript: status.active,
    dictation: false, voice_session: false, processing: false });
} else if (command === "preflight-record") {
  const intent = args[args.indexOf("--intent") + 1];
  const call = intent === "call";
  const route = readFileSync(process.env.MINUTES_CONFIG_PATH, "utf8").includes("core-audio-tap")
    ? "Core Audio Process Tap" : "Fixture route";
  output({ intent, input_device: (flags.virtual ? "Loopback" : "Fixture microphone") + (call ? " + " + route : ""),
    microphone_permission: flags.denied ? "denied" : flags.microphone ?? "granted", screen_recording_permission: "granted",
    system_audio_ready: call && !flags.noSystem, allow_degraded: false,
    blocking_reason: flags.lost || flags.noSidecar ? "unavailable" : null, blocking_kind: flags.missingModel ? "model" : null });
} else if (command === "transcript" && args.includes("--status")) {
  const starting = status.active && Date.now() < status.readyAt;
  output({ ...status, ...(starting && { active: false, diagnostic: "sidecar starting" }), line_count: flags.count ?? (all.filter(e => e.session_id === status.session_id).at(-1)?.line ?? 0) });
} else if (command === "events" && args.includes("--since-seq") && args[args.indexOf("--event-type")+1] === "live.utterance.final") {
  if (flags.brokenOutput) {
    process.stdout.write('[{"event_type":"live.utterance.final"');
  } else {
    const cursor = Number(args[args.indexOf("--since-seq") + 1]);

    const limit = Number(args[args.indexOf("--limit") + 1]);
    output(all.filter(({ seq }) => seq > cursor).slice(0, limit));
  }
} else if ((command === "record" && args.includes("--call")) || (command === "live" && args.includes("--mic-only"))) {
  const sources = args.flatMap((arg, index) => arg === "--source" ? [args[index + 1]] : []);
  if ((command === "record" ? sources[0] : args[args.indexOf("--device") + 1]) !== "Fixture microphone") process.exit(2);
  const session = flags.session ?? randomUUID();
  const source = command === "record" ? "recording-sidecar" : "standalone";
  const path = join(root, "live.jsonl");
  writeFileSync(path, "", { mode: 0o600 });
  const pending = record + "." + process.pid;
  writeFileSync(pending, JSON.stringify({ active: true, readyAt: Date.now() + (flags.startMs ?? 0), sources, pid: process.pid, session_id: session, source, jsonl_path: path, recognition: args[args.indexOf("--language") + 1] }),
    { flag: "wx", mode: 0o600 });
  linkSync(pending, record);
  unlinkSync(pending);
  const files = readdirSync(join(root, "output")).filter((file) => file.endsWith(".md")).sort();
  const id = process.env.PASEO_BOTS_MINUTES_REPLAY_RUN;
  if (!id || !/^[0-9a-f-]{36}$/u.test(id)) throw new Error("Replay needs a meeting ID");
  const progress = join(root, id + ".progress");
  let previous = read(progress, null);
  if (!previous) {
    const position = read(rotation, 0);
    write(rotation, position + 1);
    previous = { file: files[position % files.length], offset: 0 };
    write(progress, previous);
  }
  const sample = readFileSync(resolve(root, "output", previous.file), "utf8");
  const lines = sample.split("## Transcript\n").at(-1).split("\n")
    .map((line) => line.replace(/^\*\*[^*]+\*\*:\s*/, "").trim()).filter(Boolean);
  let index = previous.offset;
  let line = 0;
  function tick() {
    const settings = read(controls, {});
    if (settings.freeze || index >= lines.length) return;
    const prior = read(events, []);
    line++;
    const event = { event_type: "live.utterance.final", seq: (prior.at(-1)?.seq ?? 0) + 1,
      session_id: settings.foreign ? "a-different-session" : session, source, transcript_path: path,
      line, text: lines[index++], offset_ms: line * 800, duration_ms: 700, speaker: null };
    appendFileSync(path, JSON.stringify({ line, ts: new Date().toISOString(), text: event.text,
      offset_ms: event.offset_ms, duration_ms: event.duration_ms, speaker: null }) + "\n");
    write(events, [...prior, event, { ...event, seq: event.seq + 1 }]);
    write(join(root, "events.seq"), event.seq + 1);
    write(progress, { file: previous.file, offset: index });
  }
  const timer = setInterval(tick, Number(process.env.PASEO_BOTS_MINUTES_REPLAY_INTERVAL) || 800);
  function finish() {
    if (read(controls, {}).stopFails) return;
    clearInterval(timer);
    const current = read(record, {});
    if (current.session_id === session) unlinkSync(record);
    process.exit(0);
  }
  process.on("SIGINT", () => {
    appendFileSync(join(root, "interrupts"), "I");
    finish();
  });
  const sentinel = join(root, "recording.stop");
  setInterval(() => {
    if (!existsSync(sentinel) || readFileSync(sentinel, "utf8") !== "stop-pid:" + process.pid) return;
    unlinkSync(sentinel);
    finish();
  }, 50);
} else {
  throw new Error("Unsupported replay command");
}
