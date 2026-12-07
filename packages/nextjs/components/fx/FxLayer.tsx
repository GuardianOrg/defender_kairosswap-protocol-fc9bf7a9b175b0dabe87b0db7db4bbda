"use client";

import React, { useEffect, useRef, useState } from "react";
import { blo } from "blo";
import { type Celebration, type SwapBubble, fx } from "~~/services/fx/fx";
import { useFxSettings } from "~~/services/fx/fxSettings";
import { installAudioUnlock } from "~~/services/fx/sfx";

/**
 * The one overlay for game-feel effects, mounted once at the app root.
 *
 * Celebrations are an "aurora bloom": light in the brand's teal→cyan, drawn on a click-through canvas
 * that exists only while it animates (no idle frame, nothing for the market chart to compete with),
 * under a serif headline that resolves out of a blur. Each event moves the light its own way:
 *  - swap opened: a shockwave and sparks that curl outward like aurora ribbons,
 *  - swap closed: sparks spiral in and the ring draws shut,
 *  - payment claimed: a column of gold and teal embers rising,
 *  - liquidity added: slow ripples with light drifting up through them.
 *
 * Other traders' swaps arrive as glass cards bottom-left, above the mobile tab bar.
 */

const BUBBLE_MS = 5200;
const MAX_BUBBLES = 3;
const MAX_SPARKS = 320;
const HEADLINE_MS = 2300;

type Spark = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Turn rate (rad/s): bends the path into a ribbon-like arc. */
  curl: number;
  size: number;
  sprite: HTMLCanvasElement;
  color: string;
  age: number;
  ttl: number;
  /** Spiral-in sparks are pulled toward this point. */
  pull?: { x: number; y: number };
  /** Gravity for this spark (negative floats up). */
  g: number;
  drag: number;
  twinkle: number;
  /** Seconds to wait before appearing (staggers a burst). */
  delay: number;
};

type Ring = {
  x: number;
  y: number;
  from: number;
  to: number;
  age: number;
  ttl: number;
  width: number;
  delay: number;
};

const rand = (min: number, max: number) => min + Math.random() * (max - min);
const pick = <T,>(xs: T[]): T => xs[Math.floor(Math.random() * xs.length)];
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);

/** Theme colours from CSS variables (Aurora, light or dark), never hex literals. */
const readTheme = () => {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const base = v("--color-base-100");
  // Additive light reads as glow on the dark base; on the light theme it would wash out to white.
  let dark = true;
  const m = /^#([0-9a-f]{6})$/i.exec(base);
  if (m) {
    const n = parseInt(m[1], 16);
    dark = 0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255) < 128;
  }
  return {
    primary: v("--color-primary") || "currentColor",
    accent: v("--color-accent") || "currentColor",
    warning: v("--color-warning") || "currentColor",
    content: v("--color-base-content") || "currentColor",
    dark,
  };
};

/** A soft round glow, rendered once per colour and stamped with drawImage (far cheaper than shadowBlur). */
const spriteCache = new Map<string, HTMLCanvasElement>();
const glowSprite = (color: string): HTMLCanvasElement => {
  const hit = spriteCache.get(color);
  if (hit) return hit;
  const size = 64;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d")!;
  const r = size / 2;
  // Colour halo, then a small bright core on top.
  const halo = g.createRadialGradient(r, r, 0, r, r, r);
  halo.addColorStop(0, color);
  halo.addColorStop(0.25, color);
  halo.addColorStop(1, "rgba(0,0,0,0)");
  g.globalAlpha = 0.55;
  g.fillStyle = halo;
  g.fillRect(0, 0, size, size);
  g.globalAlpha = 1;
  const core = g.createRadialGradient(r, r, 0, r, r, r * 0.22);
  core.addColorStop(0, "rgba(255,255,255,0.95)");
  core.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = core;
  g.fillRect(0, 0, size, size);
  spriteCache.set(color, c);
  return c;
};

/** Seed sparks and rings for one celebration. Coordinates are CSS pixels. */
const seedBurst = (c: Celebration, w: number, h: number, theme: ReturnType<typeof readTheme>) => {
  const cx = w / 2;
  const cy = h * 0.42;
  const k = c.intensity;
  const sparks: Spark[] = [];
  const rings: Ring[] = [];
  const reach = Math.min(w, h);
  const palette = c.kind === "claimed" ? [theme.warning, theme.warning, theme.primary] : [theme.primary, theme.accent];
  const spark = (s: Partial<Spark> & Pick<Spark, "x" | "y" | "vx" | "vy">): Spark => {
    const color = pick(palette);
    return {
      curl: 0,
      size: rand(14, 26),
      sprite: glowSprite(color),
      color,
      age: 0,
      ttl: rand(1.3, 2.3),
      g: 90,
      drag: 1.5,
      twinkle: rand(6, 14),
      delay: 0,
      ...s,
    };
  };

  switch (c.kind) {
    case "swapOpened": {
      rings.push({ x: cx, y: cy, from: 8, to: reach * 0.42, age: 0, ttl: 1.0, width: 2.5, delay: 0 });
      rings.push({ x: cx, y: cy, from: 4, to: reach * 0.3, age: 0, ttl: 1.2, width: 1, delay: 0.12 });
      const n = Math.round(110 + 170 * k);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + rand(-0.08, 0.08);
        const sp = rand(260, 720) * (0.7 + 0.3 * k);
        sparks.push(
          spark({
            x: cx + Math.cos(a) * 6,
            y: cy + Math.sin(a) * 6,
            vx: Math.cos(a) * sp,
            vy: Math.sin(a) * sp,
            // Every spark bends the same way, so the burst reads as one swirling bloom rather than noise.
            curl: rand(1.6, 3.2),
            drag: 1.1,
            g: 60,
            delay: rand(0, 0.08),
          }),
        );
      }
      break;
    }
    case "swapClosed": {
      const R = reach * 0.34;
      rings.push({ x: cx, y: cy, from: R, to: 6, age: 0, ttl: 1.1, width: 2, delay: 0.1 });
      const n = Math.round(90 + 110 * k);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const r = R * rand(0.85, 1.25);
        // Tangential start velocity + a pull toward the centre = a spiral that closes on itself.
        sparks.push(
          spark({
            x: cx + Math.cos(a) * r,
            y: cy + Math.sin(a) * r,
            vx: -Math.sin(a) * rand(360, 520),
            vy: Math.cos(a) * rand(360, 520),
            pull: { x: cx, y: cy },
            g: 0,
            drag: 0.9,
            ttl: rand(1.0, 1.5),
            delay: rand(0, 0.2),
          }),
        );
      }
      break;
    }
    case "claimed": {
      const baseY = h * 0.78;
      rings.push({ x: cx, y: baseY, from: 4, to: reach * 0.1, age: 0, ttl: 0.7, width: 2, delay: 0 });
      const n = Math.round(80 + 120 * k);
      for (let i = 0; i < n; i++) {
        sparks.push(
          spark({
            x: cx + rand(-40, 40),
            y: baseY,
            vx: rand(-220, 220),
            vy: -rand(600, 1150) * (0.75 + 0.25 * k),
            curl: rand(-0.8, 0.8),
            g: 520,
            drag: 0.9,
            size: rand(8, 18),
            delay: rand(0, 0.35),
          }),
        );
      }
      break;
    }
    case "lpSupplied": {
      for (let i = 0; i < 3; i++) {
        rings.push({
          x: cx,
          y: cy,
          from: 6,
          to: reach * (0.22 + i * 0.08),
          age: 0,
          ttl: 1.5,
          width: 1.5,
          delay: i * 0.22,
        });
      }
      const n = Math.round(60 + 90 * k);
      for (let i = 0; i < n; i++) {
        sparks.push(
          spark({
            x: cx + rand(-reach * 0.25, reach * 0.25),
            y: cy + rand(-20, reach * 0.18),
            vx: rand(-20, 20),
            vy: -rand(50, 150),
            curl: rand(-0.6, 0.6),
            g: -30,
            drag: 0.4,
            size: rand(8, 16),
            ttl: rand(1.6, 2.6),
            delay: rand(0, 0.6),
          }),
        );
      }
      break;
    }
  }
  return { sparks, rings };
};

/** Canvas renderer. Mounted only while a burst is alive; unmounts itself through onDone. */
const Bloom = ({ burst, onDone }: { burst: { celebration: Celebration; key: number }; onDone: () => void }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const state = useRef<{ sparks: Spark[]; rings: Ring[] }>({ sparks: [], rings: [] });
  const frame = useRef<number | null>(null);
  /** The last burst seeded, so a Strict Mode effect replay restarts the loop without doubling the light. */
  const seededKey = useRef<number | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    const canvas = canvasRef.current;
    const g = canvas?.getContext("2d");
    if (!canvas || !g) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr);
    if (canvas.height !== Math.round(h * dpr)) canvas.height = Math.round(h * dpr);

    const theme = readTheme();
    if (seededKey.current !== burst.key) {
      seededKey.current = burst.key;
      const seeded = seedBurst(burst.celebration, w, h, theme);
      const room = Math.max(0, MAX_SPARKS - state.current.sparks.length);
      state.current.sparks.push(...seeded.sparks.slice(0, room));
      state.current.rings.push(...seeded.rings);
    }

    if (frame.current !== null) return; // Already running: the new light joins the same loop.

    const ringGradient = g.createLinearGradient(0, 0, w, h);
    ringGradient.addColorStop(0, theme.primary);
    ringGradient.addColorStop(1, theme.accent);

    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      g.globalCompositeOperation = theme.dark ? "lighter" : "source-over";

      const rings: Ring[] = [];
      for (const r of state.current.rings) {
        r.age += dt;
        const t = (r.age - r.delay) / r.ttl;
        if (t >= 1) continue;
        rings.push(r);
        if (t < 0) continue;
        const e = easeOut(t);
        g.globalAlpha = (1 - t) * 0.9;
        g.strokeStyle = ringGradient;
        const radius = r.from + (r.to - r.from) * e;
        // A wide, faint pass under the crisp line gives the ring a soft glow without shadowBlur.
        g.lineWidth = r.width * 7;
        g.globalAlpha = (1 - t) * 0.12;
        g.beginPath();
        g.arc(r.x, r.y, radius, 0, Math.PI * 2);
        g.stroke();
        g.lineWidth = r.width * (1 - t * 0.6);
        g.globalAlpha = (1 - t) * 0.9;
        g.stroke();
      }
      state.current.rings = rings;

      const alive: Spark[] = [];
      g.lineCap = "round";
      for (const s of state.current.sparks) {
        s.age += dt;
        if (s.age < s.delay) {
          alive.push(s);
          continue;
        }
        const life = (s.age - s.delay) / s.ttl;
        if (life >= 1) continue;
        if (s.curl) {
          const cos = Math.cos(s.curl * dt);
          const sin = Math.sin(s.curl * dt);
          const vx = s.vx * cos - s.vy * sin;
          s.vy = s.vx * sin + s.vy * cos;
          s.vx = vx;
        }
        if (s.pull) {
          s.vx += (s.pull.x - s.x) * 6 * dt;
          s.vy += (s.pull.y - s.y) * 6 * dt;
        }
        s.vy += s.g * dt;
        const damp = 1 - s.drag * dt;
        s.vx *= damp;
        s.vy *= damp;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        if (s.y > h + 60 || s.y < -60) continue;
        alive.push(s);

        // Fade in fast, hold, fade out; a twinkle rides on top in the second half.
        const fade = life < 0.08 ? life / 0.08 : life > 0.6 ? (1 - life) / 0.4 : 1;
        const tw = life > 0.45 ? 0.6 + 0.4 * Math.sin(s.age * s.twinkle) : 1;
        const alpha = fade * tw;
        // Motion streak: a short line behind the spark, its length set by speed.
        g.globalAlpha = alpha * 0.45;
        g.strokeStyle = s.color;
        g.lineWidth = Math.max(0.8, s.size * 0.1);
        g.beginPath();
        g.moveTo(s.x - s.vx * 0.07, s.y - s.vy * 0.07);
        g.lineTo(s.x, s.y);
        g.stroke();
        const size = s.size * (1 - life * 0.45);
        g.globalAlpha = alpha;
        g.drawImage(s.sprite, s.x - size / 2, s.y - size / 2, size, size);
      }
      state.current.sparks = alive;

      g.globalAlpha = 1;
      g.globalCompositeOperation = "source-over";
      if (alive.length || state.current.rings.length) {
        frame.current = requestAnimationFrame(tick);
      } else {
        frame.current = null;
        g.clearRect(0, 0, w, h);
        onDoneRef.current();
      }
    };
    frame.current = requestAnimationFrame(tick);
  }, [burst]);

  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      // Null it too: Strict Mode replays effects after this cleanup, and a stale id would stop the
      // replayed effect from restarting the loop.
      frame.current = null;
    },
    [],
  );

  return (
    <canvas ref={canvasRef} aria-hidden="true" className="pointer-events-none fixed inset-0 z-[60] h-full w-full" />
  );
};

/** The serif headline: each letter resolves out of a blur, then the line lifts away. */
const Headline = ({ celebration }: { celebration: Celebration }) => {
  const reduced = celebration.reducedMotion;
  return (
    <div
      role="status"
      className={`pointer-events-none fixed inset-x-4 top-[42%] z-[61] -translate-y-1/2 text-center ${reduced ? "fx-headline-fade" : "fx-headline"}`}
    >
      <div aria-hidden="true" className="fx-orb absolute left-1/2 top-1/2 -z-10 h-56 w-[min(36rem,90vw)]" />
      <p className="fx-title m-0 text-[clamp(2.5rem,7vw,4.75rem)] leading-none">
        {reduced
          ? celebration.title
          : celebration.title.split("").map((ch, i) => (
              <span
                key={i}
                className="fx-letter"
                style={
                  {
                    animationDelay: `${120 + i * 38}ms`,
                    "--fx-pos": `${(i / Math.max(1, celebration.title.length - 1)) * 100}%`,
                    "--fx-n": celebration.title.length,
                  } as React.CSSProperties
                }
              >
                {ch === " " ? " " : ch}
              </span>
            ))}
      </p>
      {celebration.caption && (
        <p
          className="fx-caption mx-auto mt-3 max-w-md text-base text-base-content/75 tabular-nums"
          style={{ animationDelay: reduced ? "0ms" : `${260 + celebration.title.length * 38}ms` }}
        >
          {celebration.caption}
        </p>
      )}
    </div>
  );
};

const shortAddress = (a: string) => (a.length > 10 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** One "someone just opened a swap" card: blockie, who, how much, which side, and a lifetime trace. */
const BubbleCard = ({ bubble }: { bubble: SwapBubble }) => {
  const avatar = /^0x[0-9a-fA-F]{40}$/.test(bubble.trader) ? blo(bubble.trader as `0x${string}`) : undefined;
  const label = `${shortAddress(bubble.trader)} opened ${bubble.amount ?? "a swap"}${bubble.side ? `, ${bubble.side}` : ""}`;
  return (
    <div
      aria-label={label}
      className="fx-card relative flex items-center gap-3 overflow-hidden rounded-2xl border border-base-content/10 bg-base-200/75 py-2.5 pl-2.5 pr-4 shadow-2xl shadow-primary/10 backdrop-blur-xl"
    >
      <span className="relative grid size-9 shrink-0 place-items-center">
        <span aria-hidden="true" className="fx-ping absolute inset-0 rounded-full border border-primary" />
        {avatar ? (
          // Data-URI blockie: next/image adds nothing here (same as BlockieAvatar).
          // eslint-disable-next-line @next/next/no-img-element
          <img src={avatar} alt="" width={36} height={36} className="size-9 rounded-full ring-1 ring-base-content/15" />
        ) : (
          <span className="size-9 rounded-full bg-primary/20" />
        )}
      </span>
      <span className="flex min-w-0 flex-col leading-tight" aria-hidden="true">
        <span className="text-[13px] text-base-content/60">
          <span className="font-mono">{shortAddress(bubble.trader)}</span> opened
        </span>
        <span className="flex items-center gap-2">
          <span className="truncate font-semibold tabular-nums">{bubble.amount ?? "a swap"}</span>
          {bubble.side && (
            <span
              className={`badge badge-sm badge-soft ${bubble.side === "Pay Fixed" ? "badge-primary" : "badge-accent"}`}
            >
              {bubble.side}
            </span>
          )}
        </span>
      </span>
      <span aria-hidden="true" className="fx-sheen pointer-events-none absolute inset-0" />
      <span aria-hidden="true" className="fx-life absolute inset-x-0 bottom-0 h-px" />
    </div>
  );
};

export const FxLayer = () => {
  const hydrate = useFxSettings(s => s.hydrate);
  const [burst, setBurst] = useState<{ celebration: Celebration; key: number } | null>(null);
  const [headline, setHeadline] = useState<{ celebration: Celebration; key: number } | null>(null);
  const [bubbles, setBubbles] = useState<SwapBubble[]>([]);

  useEffect(() => {
    hydrate();
    installAudioUnlock();
  }, [hydrate]);

  useEffect(() => {
    const timers = new Set<number>();
    const later = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
    };

    const offCelebrate = fx.onCelebrate(celebration => {
      const key = Date.now() + Math.random();
      if (!celebration.reducedMotion) setBurst({ celebration, key });
      setHeadline({ celebration, key });
      later(() => setHeadline(hd => (hd?.key === key ? null : hd)), HEADLINE_MS);
    });
    const offBubble = fx.onBubble(bubble => {
      setBubbles(bs => [...bs.filter(b => b.id !== bubble.id), bubble].slice(-MAX_BUBBLES));
      later(() => setBubbles(bs => bs.filter(b => b.id !== bubble.id)), BUBBLE_MS);
    });
    return () => {
      offCelebrate();
      offBubble();
      timers.forEach(id => window.clearTimeout(id));
    };
  }, []);

  return (
    <>
      {burst && <Bloom burst={burst} onDone={() => setBurst(null)} />}
      {headline && <Headline key={headline.key} celebration={headline.celebration} />}

      <div
        aria-live="polite"
        className="pointer-events-none fixed left-4 z-[55] flex w-[min(22rem,calc(100vw-2rem))] flex-col items-start gap-2 bottom-[calc(16px+var(--app-bottom-inset))]"
      >
        {bubbles.map(b => (
          <BubbleCard key={b.id} bubble={b} />
        ))}
      </div>

      <style jsx global>{`
        .fx-title {
          font-family: var(--font-instrument-serif, "Instrument Serif"), serif;
          font-style: italic;
          letter-spacing: -0.01em;
          background: linear-gradient(100deg, var(--color-primary) 10%, var(--color-accent) 90%);
          -webkit-background-clip: text;
          background-clip: text;
          color: transparent;
          padding: 0 0.1em 0.08em;
        }
        /* Each letter carries its own slice of one word-wide gradient, so the per-letter blur and lift
           don't break the background clip. */
        .fx-letter {
          display: inline-block;
          background: linear-gradient(100deg, var(--color-primary) 10%, var(--color-accent) 90%);
          background-size: calc(var(--fx-n) * 100%) 100%;
          background-position: var(--fx-pos) 0;
          -webkit-background-clip: text;
          background-clip: text;
          color: transparent;
          animation: fx-letter 0.7s cubic-bezier(0.2, 0.8, 0.2, 1) both;
        }
        .fx-orb {
          transform: translate(-50%, -50%);
          background: radial-gradient(
            closest-side,
            color-mix(in oklab, var(--color-primary) 22%, transparent),
            color-mix(in oklab, var(--color-accent) 8%, transparent) 60%,
            transparent
          );
          filter: blur(24px);
        }
        .fx-headline {
          animation: fx-headline-out 0.6s ease-in ${HEADLINE_MS - 600}ms forwards;
        }
        .fx-headline .fx-orb {
          animation: fx-orb 0.9s ease-out both;
        }
        .fx-caption {
          animation: fx-rise 0.6s cubic-bezier(0.2, 0.8, 0.2, 1) both;
        }
        .fx-headline-fade {
          animation:
            fx-fade-in 0.3s ease-out both,
            fx-fade-out 0.4s ease-in ${HEADLINE_MS - 400}ms forwards;
        }
        .fx-card {
          animation:
            fx-card-in 0.6s cubic-bezier(0.2, 1.2, 0.3, 1) both,
            fx-card-out 0.45s ease-in ${BUBBLE_MS - 450}ms forwards;
        }
        .fx-ping {
          animation: fx-ping 1.2s cubic-bezier(0, 0, 0.2, 1) 0.25s both;
        }
        .fx-sheen {
          background: linear-gradient(
            105deg,
            transparent 35%,
            color-mix(in oklab, var(--color-primary) 18%, transparent) 50%,
            transparent 65%
          );
          transform: translateX(-100%);
          animation: fx-sheen 1.1s ease-out 0.25s forwards;
        }
        .fx-life {
          background: linear-gradient(90deg, var(--color-primary), var(--color-accent));
          transform-origin: left;
          animation: fx-life ${BUBBLE_MS}ms linear forwards;
          opacity: 0.7;
        }
        @keyframes fx-letter {
          from {
            opacity: 0;
            filter: blur(10px);
            transform: translateY(0.35em) scale(1.08);
          }
          to {
            opacity: 1;
            filter: blur(0);
            transform: none;
          }
        }
        @keyframes fx-rise {
          from {
            opacity: 0;
            transform: translateY(8px);
          }
        }
        @keyframes fx-orb {
          from {
            opacity: 0;
            transform: translate(-50%, -50%) scale(0.4);
          }
        }
        @keyframes fx-headline-out {
          to {
            opacity: 0;
            transform: translateY(calc(-50% - 18px));
            filter: blur(6px);
          }
        }
        @keyframes fx-card-in {
          from {
            opacity: 0;
            transform: translateX(-28px) scale(0.94);
            filter: blur(6px);
          }
        }
        @keyframes fx-card-out {
          to {
            opacity: 0;
            transform: translateY(-10px) scale(0.97);
            filter: blur(4px);
          }
        }
        @keyframes fx-ping {
          from {
            opacity: 0.9;
            transform: scale(1);
          }
          to {
            opacity: 0;
            transform: scale(1.9);
          }
        }
        @keyframes fx-sheen {
          to {
            transform: translateX(100%);
          }
        }
        @keyframes fx-life {
          to {
            transform: scaleX(0);
          }
        }
        @keyframes fx-fade-in {
          from {
            opacity: 0;
          }
        }
        @keyframes fx-fade-out {
          to {
            opacity: 0;
          }
        }
        @media (prefers-reduced-motion: reduce) {
          .fx-card,
          .fx-ping,
          .fx-sheen {
            animation-name: fx-fade-in;
          }
          .fx-sheen {
            display: none;
          }
          .fx-card {
            animation:
              fx-fade-in 0.3s ease-out both,
              fx-fade-out 0.4s ease-in ${BUBBLE_MS - 400}ms forwards;
          }
        }
      `}</style>
    </>
  );
};
