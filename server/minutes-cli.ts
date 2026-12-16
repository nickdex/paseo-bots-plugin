import { execFile, spawn } from "node:child_process";
import { access, constants, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { parse, stringify } from "smol-toml";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { UnconfirmedStop, type MeetingDriver, type MeetingSegment } from "./meetings.ts";
import { bindOriginal } from "./minutes-original.ts";
import { transcriptForOutput } from "./minutes-text.ts";
import { defaultMinutesLanguage } from "../shared/minutes-language.ts";
import type { ConnectProvider } from "./connect-provider.ts";

export const bundledMinutes = "/Applications/Minutes.app/Contents/MacOS/minutes";
const execute = promisify(execFile);
const statusSchema = z.object({ active: z.boolean(), line_count: z.int().nonnegative(), pid: z.int().positive().nullable(),
  session_id: z.string().min(1).optional(), source: z.enum(["standalone", "recording-sidecar"]).optional(),
  diagnostic: z.string().optional(), remote_audio: z.string().optional(), jsonl_path: z.string().min(1).nullable(), disabled: z.unknown().optional() });
const eventSchema = z.object({
  event_type: z.literal("live.utterance.final"), seq: z.int().positive(), session_id: z.string().min(1),
  source: statusSchema.shape.source.unwrap(), transcript_path: z.string().min(1),
  duration_ms: z.int().nonnegative().optional(), speaker: z.string().nullable().optional(),
  line: z.int().positive(), text: z.string().max(32_000), offset_ms: z.int().nonnegative().max(24 * 60 * 60_000),
});
const eventPageSize = 32;
const eventIdentity = eventSchema.pick({ seq: true, session_id: true, source: true, transcript_path: true, event_type: true });
const captureStatus = z.object({
  recording: z.boolean(), pid: z.int().positive().nullable(), live_transcript: z.boolean(),
  dictation: z.boolean(), voice_session: z.boolean(), processing: z.boolean(),
});
const readiness = z.object({
  intent: z.enum(["room", "call"]), input_device: z.string().min(1), allow_degraded: z.boolean(),
  microphone_permission: z.string(), screen_recording_permission: z.string(), system_audio_ready: z.boolean(),
  blocking_reason: z.string().nullable(), blocking_kind: z.string().nullable(),
});

async function optionalFile(path: string) {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function initialCursor(root: string) {
  const value = await optionalFile(join(root, "events.seq"));
  if (value === undefined) {
    // A missing cursor is only safe in an empty database.
    const entries = await readdir(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    if (!entries.some(name => /^events(?:\..+)?\.jsonl$/u.test(name))) return 0;
  }
  if (!value || !/^\d+$/u.test(value.trim()) || !Number.isSafeInteger(Number(value))) throw new Error("binding");
  return Number(value);
}

async function physicalInput(name: string) {
  const { stdout } = await execute("/usr/sbin/system_profiler", ["SPAudioDataType", "-json"], { timeout: 3500 });
  const devices = z.object({ SPAudioDataType: z.array(z.object({ _items: z.array(z.object({
    _name: z.string(), coreaudio_device_input: z.number().optional(), coreaudio_device_transport: z.string().optional(),
  })) })) }).parse(JSON.parse(stdout)).SPAudioDataType.flatMap(group => group._items).filter(item => item._name === name);
  return devices.length === 1 && Boolean(devices[0].coreaudio_device_input) &&
    /^coreaudio_device_type_(builtin|usb|bluetooth|bluetoothle|thunderbolt)$/u.test(devices[0].coreaudio_device_transport ?? "");
}

export function createMinutesCli({ replay, onDisconnect }: { replay?: string; onDisconnect(): Promise<void> }) {
  const simulated = Boolean(replay && isAbsolute(replay) && replay !== bundledMinutes);
  const executable = simulated ? replay! : bundledMinutes;
  async function command(args: string[], signal?: AbortSignal, env = process.env) {
    const { stdout } = await execute(executable, args, { timeout: 2500, maxBuffer: 1024 * 1024, signal, env });
    return stdout;
  }
  async function json(args: string[]) {
    return JSON.parse(await command(args)) as unknown;
  }
  async function version(signal?: AbortSignal) {
    const [output, transcript, events] = await Promise.all([
      command(["--version"], signal), command(["transcript", "--help"], signal), command(["events", "--help"], signal),
    ]);
    if (!/^minutes \d+\.\d+\.\d+/m.test(output) || !transcript.includes("--status") || !events.includes("--since-seq")) {
      throw new Error("unsupported");
    }
    return output.split(/\r?\n/u, 1)[0]!;
  }

  const provider: ConnectProvider = {
    async inspect(_app, { signal }) {
      if (!simulated && process.platform !== "darwin") return "platform_unsupported";
      try {
        await access(executable, constants.X_OK);
        await version(signal);
        return "ready";
      } catch {
        return "install_required";
      }
    },
    async authorize(_app, { signal, commit }) {
      await commit({ kind: "minutes", account: await version(signal), language: defaultMinutesLanguage });
    },
    async tools() { return []; },
    async read() { throw new Error("CONNECT_TOOL_DENIED"); },
    async dispose() { await onDisconnect(); },
  };

  const status = async () => statusSchema.parse(await json(["transcript", "--status", "--format", "json"]));
  const capture = async () => captureStatus.parse(await json(["status"]));
  const sessions = new Set<string>();
  const data = process.env.MINUTES_DATA_DIR;
  const root = simulated ? process.env.PASEO_BOTS_MINUTES_REPLAY_DIR! :
    data && isAbsolute(data) ? data : join(homedir(), ".minutes");
  const configPath = simulated ? join(root, "fixture.toml") : process.env.MINUTES_CONFIG_PATH ||
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "minutes/config.toml");
  async function route(online: boolean) {
    const intent = online ? "call" : "room";
    const config = parse(await optionalFile(configPath) ?? "");
    const recording = z.object({ capture_backend: z.string().default("cpal"), device: z.string().optional(),
      allow_degraded_call_capture: z.boolean().optional(),
      sources: z.object({ voice: z.string().optional(), call: z.string().optional() }).optional(),
    }).parse(config.recording ?? {});
    const backend = recording.capture_backend.trim().toLowerCase();
    if (online && (recording.allow_degraded_call_capture || !["cpal", "core-audio-tap"].includes(backend))) throw new Error("source");
    const voice = recording.sources?.voice || recording.device;
    const call = recording.sources?.call || "auto";
    // preflight-record does not apply record's --source overrides. Project only
    // the route into a private preflight file, never the user's other settings.
    const dir = await mkdtemp(join(tmpdir(), "minutes-route-"));
    const path = join(dir, "route.toml");
    let info;
    try {
      await writeFile(path, stringify({ recording: { capture_backend: backend, sources: {
        ...(voice && { voice }), ...(online && { call }),
      } } }), { mode: 0o600 });
      const output = await command(["preflight-record", "--intent", intent, "--json"], undefined,
        { ...process.env, MINUTES_CONFIG_PATH: path });
      info = readiness.parse(JSON.parse(output));
    } catch {
      throw new Error("source");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    if (!["granted", "not_determined"].includes(info.microphone_permission) ||
        (online && info.screen_recording_permission !== "granted")) throw new Error("permission");
    if (info.blocking_kind === "model") throw new Error("model");
    const [device, system, extra] = info.input_device.split(" + ");
    if (info.intent !== intent || info.allow_degraded || info.blocking_kind || info.blocking_reason || extra !== undefined ||
        (online && (!info.system_audio_ready || !system)) || !(simulated ? device === "Fixture microphone" : await physicalInput(device))) {
      throw new Error("source");
    }
    if (online && backend === "core-audio-tap" && system !== "Core Audio Process Tap") throw new Error("source");
    if (online && backend === "cpal" && call !== "auto" && system !== call) throw new Error("source");
    if (online && z.object({ recording_sidecar: z.boolean().optional() }).parse(config.live_transcript ?? {}).recording_sidecar === false) {
      throw new Error("source");
    }
    return { device, input: info.input_device, backend, system: backend === "core-audio-tap" ? "auto" : system };
  }
  async function check(environment: "online" | "offline") {
    const online = environment === "online";
    const [state, before] = await Promise.all([capture(), status()]);
    if (state.recording || state.processing || state.dictation || state.voice_session || state.live_transcript || before.active) throw new Error("busy");
    const input = await route(online);
    if (!simulated) {
      const capabilities = z.object({ features: z.object({ events_since_seq: z.boolean(),
        read_live_transcript: z.boolean() }) }).parse(await json(["capabilities", "--json"]));
      if (!capabilities.features.events_since_seq || !capabilities.features.read_live_transcript) throw new Error("unsupported");
    }
    const { device, system, backend, input: name } = input;
    return { device, system, backend, input: name, before, cursor: await initialCursor(root) };
  }

  const driver: MeetingDriver = {
    simulated, check,
    async start(environment, id, language) {
      const online = environment === "online";
      const source = online ? "recording-sidecar" : "standalone";
      const ready = await check(environment);
      const args = online ? ["record", "--call", "--source", ready.device, "--source", ready.system] :
        ["live", "--mic-only", "--device", ready.device];
      args.push("--language", language.recognition);
      const child = spawn(executable, args, { stdio: "ignore", env: simulated ?
        { ...process.env, PASEO_BOTS_MINUTES_REPLAY_RUN: id } : process.env });
      let closed = false;
      let signalled = false;
      let uncertain = false;
      const exit = new Promise<void>((resolve) => {
        child.once("close", () => { closed = true; resolve(); });
        child.once("error", () => undefined);
      });
      let bound: Awaited<ReturnType<typeof status>> | undefined;
      let original: Awaited<ReturnType<typeof bindOriginal>> | undefined;
      let cursor = ready.cursor;
      let lastLine = 0;
      let expected = 0;
      let pendingCount = 0;
      let missingAudio = false;
      async function verify() {
        const current = await status();
        if (closed || !current.active || current.pid !== child.pid || current.source !== source || current.disabled ||
            current.session_id !== bound?.session_id || current.jsonl_path !== bound?.jsonl_path) throw new Error("binding");
        if (current.diagnostic?.trim()) throw new Error("interrupted");
        missingAudio = online && current.remote_audio === "missing";
        expected = Math.max(expected, current.line_count);
      }
      async function drain(final: boolean) {
        if (!bound?.session_id) throw new Error("binding");
        let rejected = false;
        let next = cursor;
        let line = lastLine;
        const events: z.infer<typeof eventSchema>[] = [];
        for (let page = 0; page < 24; page++) {
          const result = z.array(z.unknown()).max(eventPageSize).parse(await json([
            "events", "--event-type", "live.utterance.final", "--since-seq", String(next), "--limit", String(eventPageSize),
          ]));
          for (const raw of result) {
            const identity = eventIdentity.safeParse(raw);
            if (!identity.success || identity.data.session_id !== bound.session_id || identity.data.source !== source ||
                identity.data.transcript_path !== bound.jsonl_path || identity.data.seq <= next) {
              const position = z.object({ seq: z.int().positive() }).safeParse(raw);
              if (!position.success || position.data.seq <= next) throw new Error("binding");
              next = position.data.seq;
              rejected = true;
              continue;
            }
            const row = eventSchema.parse(raw);
            next = row.seq;
            if (row.line <= line) continue;
            line = row.line;
            events.push(row);
          }
          if (result.length < eventPageSize) break;
          if (page === 23) throw new Error("interrupted");
        }
        if (!final) await verify();
        cursor = next;
        if (rejected && !events.length) throw new Error("binding");
        lastLine = line;
        const native = await original?.snapshot(events, final);
        return events.map((row, index) => {
          const text = transcriptForOutput(row.text, language.output);
          return { line: row.line, text, ...(text !== row.text && { original: row.text }), offsetMs: row.offset_ms,
            native: native?.[index] };
        });
      }
      async function stopped() {
        if (!closed) return false;
        const [current, state] = await Promise.all([status(), capture()]);
        return (!current.active || (current.pid !== child.pid && !!current.session_id && current.session_id !== bound?.session_id)) &&
          (!state.recording || (state.pid !== null && state.pid !== child.pid));
      }
      const segment: MeetingSegment = {
        device: ready.device,
        async read() {
          await verify();
          const current = await route(online).catch(() => { throw new Error("source"); });
          if (current.input !== ready.input || current.backend !== ready.backend) throw new Error("source");
          const lines = await drain(false);
          // The CLI publishes status just before it appends the corresponding event.
          if (pendingCount > lastLine) uncertain = true;
          pendingCount = expected;
          return lines;
        },
        async readFinal() {
          if (!closed || !bound) throw new Error("binding");
          return drain(true);
        },
        remoteMissing: () => missingAudio,
        originalMissing: () => !original || original.failed,
        originalConfirmed: () => original?.confirmed === true,
        incomplete: () => uncertain || (closed && lastLine < expected),
        stopped,
        async stop(retry) {
          if (!signalled) {
            await verify().catch(() => { uncertain = true; });
            if (!closed) signalled = child.kill("SIGINT");
          } else if (retry && !closed && child.pid && bound) {
            // A second SIGINT forces Minutes to quit. Publish its PID-scoped stop request atomically instead.
            await verify();
            const temp = await mkdtemp(join(root, ".stop-"));
            try {
              const path = join(temp, "recording.stop");
              await writeFile(path, "stop-pid:" + child.pid, { mode: 0o600 });
              if (!closed) await rename(path, join(root, "recording.stop"));
            } finally {
              await rm(temp, { recursive: true, force: true });
            }
          }
          await original?.close();
          await Promise.race([exit, delay(2000, undefined, { ref: false })]);
          return stopped();
        },
      };
      try {
        const deadline = Date.now() + 10_000;
        while (!closed && Date.now() <= deadline) {
          const current = await status();
          if (current.diagnostic === "sidecar still starting") break;
          if ((current.active && current.pid !== child.pid) || current.disabled) break;
          if (current.active && current.session_id && (current.session_id === ready.before.session_id || sessions.has(current.session_id))) break;
          if (current.active && current.pid === child.pid && current.source === source &&
              current.session_id &&
              current.jsonl_path && isAbsolute(current.jsonl_path)) {
            if (online && (await capture()).pid !== child.pid) break;
            bound = current;
            await verify();
            if (current.jsonl_path === join(root, simulated ? "live.jsonl" : "live-transcript.jsonl")) {
              original = await bindOriginal(current.jsonl_path).catch(() => undefined);
            }
            sessions.add(current.session_id);
            return segment;
          }
          await delay(120);
        }
      } catch {
        // Only the process launched here can be stopped.
      }
      if (!await segment.stop().catch(() => false)) throw new UnconfirmedStop(segment);
      throw new Error("binding");
    },
  };
  return { provider, driver };
}
