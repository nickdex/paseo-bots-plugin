import { staticLayers } from "../shared/avatar";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AvatarPack, BotAvatarElement } from "@bot-avatar/core";
import type { Bot } from "../shared/bots";
import { portraitLayout } from "./portrait-layout";

export type PortraitActivity = "pending" | "running" | "finished" | "failed" | null;
type Props = {
  bot: Pick<Bot, "portrait" | "color">;
  size: number;
  eyeColor: string;
  activity?: PortraitActivity;
  hovered: boolean;
  reduceMotion?: boolean;
  fallback: ReactNode;
  custom?: { pack: AvatarPack; revision: string };
  onPreview?(success: boolean): void;
};

export function makePack(portrait: Bot["portrait"], color: string, eyeColor: string, size: number, textureSize = 256): AvatarPack {
  const { body, left, right, top, height } = portraitLayout(portrait, size);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = textureSize;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  ctx.scale(canvas.width / size, canvas.height / size);
  const center = body.top + body.height / 2;
  const radius = body.radius * size;
  const bottom = (body.bottomRadius ?? body.radius) * size;
  function drawBody(ctx: CanvasRenderingContext2D) {
    ctx.save();
    ctx.translate(size / 2, center * size);
    if (body.rotation) ctx.rotate(parseFloat(body.rotation) * Math.PI / 180);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(-body.width * size / 2, -body.height * size / 2, body.width * size, body.height * size,
      [radius, radius, bottom, bottom]);
    ctx.fill();
    ctx.restore();
  }
  drawBody(ctx);
  const face = canvas.toDataURL();
  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = eyeColor;
  for (const eye of [left, right]) {
    ctx.beginPath();
    ctx.roundRect(eye.x, top, eye.width, height, Math.min(eye.width, height) / 2);
    ctx.fill();
  }
  const eyes = canvas.toDataURL();
  ctx.globalCompositeOperation = "destination-over";
  drawBody(ctx);
  return {
    format: "bot-avatar-pack", version: 1, layers: { face, eyes, flat: canvas.toDataURL() },
    rig: {
      head: { x: .5, y: center, rx: body.width / 2, ry: body.height / 2, depth: .12, profile: 1 },
      bumps: [], outlineFill: 0, shade: 0, camera: 3.2, overflow: .06, reach: 1.4,
      rest: { yaw: 0, pitch: 0 }, idle: { yaw: 0, pitch: 0 },
      headYaw: [-10, 10], headPitch: [-6, 6], gazeYaw: [-35, 35], gazePitch: [-25, 25],
      eyes: {
        mode: "sprite", perDeg: .00085, x: [-.025, .025], y: [-.014, .014],
        at: [(left.x + left.width / 2) / size, (right.x + right.width / 2) / size, (top + height / 2) / size],
      },
    },
  };
}

function animate(avatar: BotAvatarElement, activity: PortraitActivity | undefined, reduced: boolean) {
  let timer: number | undefined;
  let played = false;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  function update() {
    window.clearInterval(timer);
    avatar.setAttribute("pose", "0 0");
    if (reduced || motion.matches || document.hidden || !avatar.offsetWidth) return;
    if (activity === "running") {
      let step = 0;
      timer = window.setInterval(() => {
        const yaw = Math.round(24 * Math.sin(step++ * Math.PI / 24));
        avatar.setAttribute("pose", yaw + " 6");
      }, 60);
    } else if (activity === "pending") {
      avatar.setAttribute("pose", "0 -10");
    } else {
      avatar.removeAttribute("pose");
      if (!played && (activity === "finished" || activity === "failed")) {
        played = true;
        if (activity === "failed") void avatar.play("shake");
        else void avatar.play({ tracks: {
          pitch: [[0, 0], [.22, 9], [.55, 0]],
          lid: [[0, 1], [.15, 0], [.55, 0], [.8, 1]],
          bend: [[0, 0], [.15, 1], [.55, 1], [.8, 0]],
        } });
      }
    }
  }
  const observer = new ResizeObserver(update);
  observer.observe(avatar);
  document.addEventListener("visibilitychange", update);
  motion.addEventListener("change", update);
  update();
  return () => {
    observer.disconnect();
    document.removeEventListener("visibilitychange", update);
    motion.removeEventListener("change", update);
    window.clearInterval(timer);
    if (played && avatar.isConnected) void avatar.play({ tracks: { yaw: [[0, 0], [.01, 0]] } });
  };
}

export function WebPortrait({ bot: { portrait, color }, eyeColor, size, activity, reduceMotion, hovered, fallback, custom, onPreview }: Props) {
  const preview = useRef(onPreview);
  preview.current = onPreview;
  const pack = custom?.pack;
  const revision = custom?.revision;
  const slot = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const container = slot.current;
    if (!container) return;
    // Multiples of 48 keep the texture close to display resolution and avoid core's power-of-two mipmap blur.
    const textureSize = 48 * Math.ceil(size * Math.min(window.devicePixelRatio || 1, 3) / 48);
    const id = revision ? "paseo-bots-custom-" + revision : "paseo-bots-" + portrait + "-" + color.slice(1) + "-" + size + "-" + textureSize;
    let disposed = false;
    let avatar: BotAvatarElement | undefined;
    let timeout: number | undefined;
    void import("@bot-avatar/core").then(() => {
      if (disposed) return;
      if (!window.BotAvatar || !window.customElements?.get("bot-avatar")) return preview.current?.(false);
      if (!window.BotAvatar.rigs[id]) window.BotAvatar.define(id, pack ?? makePack(portrait, color, eyeColor, size, textureSize));
      avatar = document.createElement("bot-avatar");
      avatar.setAttribute("rig", id);
      avatar.setAttribute("track", "page");
      avatar.setAttribute("blink", "off");
      avatar.style.width = size + "px";
      avatar.addEventListener("load", () => {
        if (disposed) return;
        window.clearTimeout(timeout);
        setReady(true);
        preview.current?.(true);
      }, { once: true });
      container.append(avatar);
      timeout = window.setTimeout(() => {
        if (!avatar?.isConnected) return;
        // Core displays the pack's flat layer as a background when WebGL cannot start.
        preview.current?.(Boolean(avatar.style.backgroundImage));
        if (avatar.style.backgroundImage) {
          if (pack && !pack.layers.flat) {
            avatar.style.backgroundImage = staticLayers(pack.layers).reverse().map((url) => 'url("' + url + '")').join(",");
          }
          setReady(true);
        } else avatar.remove();
      }, 3000);
    }).catch(() => {
      avatar?.remove();
      if (!disposed) preview.current?.(false);
    });
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      avatar?.remove();
      window.BotAvatar?.undefine(id);
    };
  }, [portrait, color, eyeColor, size, pack, revision]);
  useEffect(() => {
    const avatar = slot.current?.querySelector("bot-avatar");
    if (ready && avatar && !avatar.style.backgroundImage) return animate(avatar, activity, Boolean(reduceMotion));
  }, [ready, activity, reduceMotion]);
  useEffect(() => {
    const avatar = slot.current?.querySelector("bot-avatar");
    if (ready && hovered && !activity && !reduceMotion && avatar && !avatar.style.backgroundImage && !avatar.hasAttribute("pose")) {
      void avatar.play("nod");
      void avatar.play("blink");
    }
  }, [ready, hovered, activity, reduceMotion]);
  return <div aria-hidden style={{ position: "relative", width: size, height: size, pointerEvents: "none" }}>
    {!ready && (onPreview && pack ? staticLayers(pack.layers).map((src, index) =>
      <img key={index} src={src} alt="" style={{ position: "absolute", inset: 0, width: size, height: size, objectFit: "contain" }} />
    ) : fallback)}
    <div ref={slot} style={{ position: "absolute", inset: 0, visibility: ready ? "visible" : "hidden" }} />
  </div>;
}
