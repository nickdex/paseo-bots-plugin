import type { AvatarPack } from "@bot-avatar/core";
import { z } from "zod";

export const avatarLimit = 2 * 1024 * 1024;
const filename = z.string().min(1).max(255).regex(/^[^/\\\x00-\x1f]+$/);
export const avatarTint = z.string().regex(/^#[0-9a-f]{6}$/i);
export const avatarFile = z.object({ name: filename, json: z.string().max(avatarLimit) });
export const libraryAvatar = z.object({ id: z.uuid(), name: filename, thumbnail: z.string().startsWith("data:image/png;base64,") });
export const avatarRef = z.object({ revision: z.uuid(), name: filename, source: z.uuid().optional(), tint: avatarTint.optional() });
export const avatarChange = z.union([
  z.strictObject({ expected: z.uuid().nullable(), file: avatarFile.nullable() }),
  z.strictObject({ expected: z.uuid().nullable(), source: z.uuid(), tint: avatarTint.optional() }),
]);
export type AvatarFile = z.infer<typeof avatarFile>;
export type LibraryAvatar = z.infer<typeof libraryAvatar>;
export type AvatarChange = z.infer<typeof avatarChange>;

const n = z.number().min(-360).max(360);
const positive = n.positive();
const pair = z.tuple([n, n]);
const triple = z.tuple([n, n, n]);
const pose = z.strictObject({ yaw: n, pitch: n });
const eyes = z.strictObject({
  mode: z.enum(["sprite", "mask", "iris"]).optional(), at: triple.optional(), scale: positive.optional(),
  x: pair, y: pair, perDeg: n, light: z.union([n, pair]).optional(),
  tint: z.union([triple, z.tuple([triple.nullable(), triple.nullable()])]).nullable().optional(),
  iris: triple.optional(), skin: triple.optional(),
}).refine((e) => e.mode === "sprite" || (e.iris && e.skin));
const rig = z.strictObject({
  head: z.strictObject({ x: n, y: n, rx: positive, ry: positive, depth: n, profile: n.optional() }),
  rest: pose, idle: pose.optional(), headYaw: pair, headPitch: pair, gazeYaw: pair, gazePitch: pair, reach: positive,
  camera: positive.optional(), overflow: z.number().min(0).max(1), zoom: positive.max(3).optional(), eyes: eyes.optional(),
  bumps: z.array(z.strictObject({
    x: n, y: n, depth: n, r: positive.optional(), rx: positive.optional(), ry: positive.optional(),
    power: n.optional(), mode: z.enum(["add", "max"]).optional(),
  }).refine((b) => b.r || (b.rx && b.ry))).max(64).optional(),
  locks: z.strictObject({
    root: n, full: n, x: pair, center: n.optional(), rootBlur: n.optional(), swing: n,
    maxSwing: positive, straighten: triple.optional(), width: triple.optional(), length: n.optional(),
  }).optional(),
  backShell: z.strictObject({ depth: n, taper: pair, uv: n.optional(), fade: n.optional(), flow: n.optional() }).optional(),
  hairDepth: n.optional(), backDepth: n.optional(), hairRamp: pair.optional(), hairSide: pair.optional(),
  hairFloat: triple.optional(), light: triple.optional(), shade: n.optional(), faceWidth: positive.optional(), outlineFill: n.optional(),
});

function invalid(): never { throw new Error("avatarInvalid"); }

export function avatarDimensions(url: string) {
  if (!url.startsWith("data:")) throw new Error("avatarExternal");
  if (!/^data:image\/(png|webp);base64,[A-Za-z0-9+/]+=*$/.test(url)) invalid();
  const bytes = atob(url.slice(url.indexOf(",") + 1));
  const view = new DataView(Uint8Array.from(bytes, (c) => c.charCodeAt(0)).buffer);
  if (url.startsWith("data:image/png;")) {
    if (!bytes.startsWith("\x89PNG\r\n\x1a\n\0\0\0\rIHDR")) invalid();
    let hasData = false;
    let ended = false;
    for (let i = 8; i < bytes.length;) {
      const length = view.getUint32(i);
      const type = bytes.slice(i + 4, i + 8);
      if (type === "acTL" || ended || (type === "IHDR" && i !== 8)) invalid();
      if (type === "IDAT" && length) hasData = true;
      if (type === "IEND" && !length) ended = true;
      i += length + 12;
      if (i > bytes.length) invalid();
    }
    if (!hasData || !ended) invalid();
    return [view.getUint32(16), view.getUint32(20)];
  }
  const uint = (offset: number) => view.getUint32(offset, true);
  if (!bytes.startsWith("RIFF") || uint(4) + 8 !== bytes.length || bytes.slice(8, 12) !== "WEBP") invalid();
  let size: number[] | undefined;
  let canvas: number[] | undefined;
  for (let i = 12; i < bytes.length;) {
    const type = bytes.slice(i, i + 4);
    const length = uint(i + 4);
    const start = i + 8;
    i = start + length + (length % 2);
    if (i > bytes.length || type === "ANIM" || type === "ANMF") invalid();
    if (type === "VP8X") {
      if (length !== 10 || (view.getUint8(start) & 2)) invalid();
      canvas = [(uint(start + 4) & 0xffffff) + 1, (uint(start + 6) >>> 8) + 1];
    }
    if (type === "VP8L" || type === "VP8 ") {
      if (size) invalid();
      if (type === "VP8L") {
        if (length < 5 || view.getUint8(start) !== 47) invalid();
        const bits = uint(start + 1);
        size = [(bits & 16383) + 1, ((bits >>> 14) & 16383) + 1];
      } else {
        if (length < 10 || bytes.slice(start + 3, start + 6) !== "\x9d\x01\x2a") invalid();
        size = [view.getUint16(start + 6, true) & 16383, view.getUint16(start + 8, true) & 16383];
      }
    }
  }
  if (!size || (canvas && String(size) !== String(canvas))) invalid();
  return size;
}

export function parseAvatar(json: string): AvatarPack {
  if (json.length > avatarLimit || new TextEncoder().encode(json).length > avatarLimit) throw new Error("avatarLarge");
  const pack = JSON.parse(json);
  function inspect(value: unknown, depth: number) {
    if (depth > 16 || (typeof value === "number" && !Number.isFinite(value))) invalid();
    if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) {
      if (["__proto__", "prototype", "constructor"].includes(key)) invalid();
      inspect(item, depth + 1);
    }
  }
  inspect(pack, 0);
  if (pack?.format !== "bot-avatar-pack" || pack.version !== 1) throw new Error("avatarVersion");
  if (!pack.layers?.face || !rig.safeParse(pack.rig).success) invalid();
  let alignment = "";
  for (const [key, layer] of Object.entries(pack.layers)) {
    if (!["face", "eyes", "hair", "back", "flat"].includes(key) || typeof layer !== "string") invalid();
    const size = avatarDimensions(layer);
    if (size.some((value) => !value || value > 1024) || (alignment && alignment !== String(size))) invalid();
    alignment = String(size);
  }
  return pack;
}

export function staticLayers({ flat, back, face, eyes, hair }: AvatarPack["layers"]) {
  return flat ? [flat] : [back, face, eyes, hair].filter((url): url is string => Boolean(url));
}
