import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { PNG } from "pngjs";
import { parseAvatar, staticLayers } from "../shared/avatar.ts";

async function webpDecoder(directory: () => Promise<string>) {
  const resolve = createRequire(join(await directory(), "package.json")).resolve;
  const binary = await readFile(resolve("@jsquash/webp/codec/dec/webp_dec.wasm"));
  const { default: decode, init } = await import("@jsquash/webp/decode.js");
  await init({ wasmBinary: Uint8Array.from(binary).buffer });
  return decode;
}

let decoder: ReturnType<typeof webpDecoder> | undefined;

async function decodeWebp(bytes: Buffer, directory: () => Promise<string>) {
  decoder ??= webpDecoder(directory).catch((error) => {
    decoder = undefined;
    throw error;
  });
  const decode = await decoder;
  return decode(Uint8Array.from(bytes).buffer);
}

async function decodeLayer(url: string, directory: () => Promise<string>) {
  const bytes = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
  return url.startsWith("data:image/png;") ? PNG.sync.read(bytes) : decodeWebp(bytes, directory);
}

const encode = (image: PNG) => "data:image/png;base64," + PNG.sync.write(image).toString("base64");

export async function validateAvatar(json: string, directory: () => Promise<string>) {
  const { layers } = parseAvatar(json);
  const preview = new PNG({ width: 64, height: 64 });
  const order = staticLayers(layers);
  for (const url of new Set([...order, ...Object.values(layers)])) {
    const image = await decodeLayer(url, directory);
    if ((url === layers.face || url === layers.flat) && !image.data.some((value, i) => i % 4 === 3 && value)) {
      throw new Error("avatarInvalid");
    }
    if (!order.includes(url)) continue;
    const { width, height, data } = image;
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
      const from = 4 * (Math.floor((y + .5) * height / 64) * width + Math.floor((x + .5) * width / 64));
      const to = 4 * (y * 64 + x);
      const alpha = data[from + 3] / 255;
      if (!alpha) continue;
      const under = (1 - alpha) * preview.data[to + 3] / 255;
      for (let c = 0; c < 3; c++) preview.data[to + c] = Math.round((data[from + c] * alpha + preview.data[to + c] * under) / (alpha + under));
      preview.data[to + 3] = Math.round(255 * (alpha + under));
    }
  }
  return encode(preview);
}

export async function renderAvatar(json: string, directory: () => Promise<string>, tint?: string) {
  const pack = parseAvatar(json);
  if (!tint) return json;
  const { width, height, data } = await decodeLayer(pack.layers.face, directory);
  const face = new PNG({ width, height });
  const rgb = [1, 3, 5].map((i) => parseInt(tint.slice(i, i + 2), 16));
  // Map the most common brightness to the chosen color, retaining lighter and darker details.
  const brightness = (i: number) => Math.round((data[i] + 2 * data[i + 1] + data[i + 2]) / 4);
  const counts = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) counts[brightness(i)] += data[i + 3];
  const base = counts.indexOf(Math.max(...counts));
  for (let i = 0; i < data.length; i += 4) {
    const level = brightness(i);
    for (let c = 0; c < 3; c++) {
      face.data[i + c] = Math.round(level < base ? rgb[c] * level / base
        : rgb[c] + (255 - rgb[c]) * (level - base) / Math.max(1, 255 - base));
    }
    face.data[i + 3] = data[i + 3];
  }
  pack.layers.face = encode(face);
  delete pack.layers.flat;
  const result = JSON.stringify(pack);
  parseAvatar(result);
  return result;
}
