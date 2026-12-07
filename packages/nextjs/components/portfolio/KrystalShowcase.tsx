"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

/**
 * Decorative crystal cluster that "grows" out of the bottom-right corner of its
 * parent card. Each facet is lit per-frame with a Blinn-Phong model against a
 * point light that follows the pointer (anywhere over the parent card), and on a
 * random 2.5–6s schedule the light sweeps across the cluster while sparkles pop
 * on the facet tips.
 *
 * Render it as a direct child of a `relative overflow-hidden` element — the
 * pointer listener attaches to the parent so the whole card drives the light.
 * Purely presentational: aria-hidden, pointer-events none.
 *
 * The gem palette matches the Krystals icon in `components/Krystals.tsx`; it is
 * brand artwork, so it stays constant across themes.
 */

type Vec3 = [number, number, number];
type Pt = [number, number];
type Shade = "dark" | "mid" | "light";

type Facet = { points: Pt[]; normal: Vec3; shade: Shade; centroid: Pt };

type CrystalSpec = {
  /** base anchor in viewBox space (sits outside the view so the root is hidden) */
  x: number;
  y: number;
  /** tilt in degrees, negative leans left */
  angle: number;
  scale: number;
  /** body height before the tip (local units) */
  body: number;
  /** tip height above the body (local units) */
  tip: number;
};

const VIEW_W = 240;
const VIEW_H = 170;

// Back to front: later crystals paint over earlier ones.
const CLUSTER: CrystalSpec[] = [
  { x: 220, y: 190, angle: 11, scale: 0.6, body: 118, tip: 44 },
  { x: 138, y: 196, angle: -50, scale: 0.66, body: 128, tip: 46 },
  { x: 196, y: 198, angle: -17, scale: 0.86, body: 156, tip: 62 },
  { x: 170, y: 184, angle: -34, scale: 0.5, body: 84, tip: 32 },
];

// Gem palette (brand artwork; see header comment).
const GEM = {
  deep: "#004c43",
  dark: "#00806f",
  mid: "#00c9aa",
  bright: "#5cffe6",
  pale: "#c9fff8",
  glow: "#00ffc8",
  white: "#ffffff",
};

const normalize = ([x, y, z]: Vec3): Vec3 => {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
};
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Hexagonal quartz point seen slightly from above: 3 body faces + 3 tip facets. */
function buildCrystal(spec: CrystalSpec): Facet[] {
  const { x, y, angle, scale, body, tip } = spec;
  const rad = (angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const tf = ([lx, ly]: Pt): Pt => [x + (lx * cos - ly * sin) * scale, y + (lx * sin + ly * cos) * scale];
  const rotN = ([nx, ny, nz]: Vec3): Vec3 => normalize([nx * cos - ny * sin, nx * sin + ny * cos, nz]);

  const w = 30; // half width
  const e = 14; // inner edge (front face is wider than the side faces)
  const sag = 7; // front top edge sits lower — reads as viewing from above
  const top = -body;
  const apex: Pt = [2, top - tip];

  const local: { pts: Pt[]; n: Vec3; shade: Shade }[] = [
    // body
    {
      pts: [
        [-w, 0],
        [-w, top],
        [-e, top + sag],
        [-e, sag],
      ],
      n: [-0.87, 0, 0.5],
      shade: "dark",
    },
    {
      pts: [
        [-e, sag],
        [-e, top + sag],
        [e, top + sag],
        [e, sag],
      ],
      n: [0, 0, 1],
      shade: "mid",
    },
    {
      pts: [
        [e, sag],
        [e, top + sag],
        [w, top],
        [w, 0],
      ],
      n: [0.87, 0, 0.5],
      shade: "light",
    },
    // tip
    {
      pts: [[-w, top], [-e, top + sag], apex],
      n: [-0.7, -0.55, 0.45],
      shade: "mid",
    },
    {
      pts: [[-e, top + sag], [e, top + sag], apex],
      n: [0, -0.5, 0.87],
      shade: "light",
    },
    {
      pts: [[e, top + sag], [w, top], apex],
      n: [0.7, -0.55, 0.45],
      shade: "light",
    },
  ];

  return local.map(({ pts, n, shade }) => {
    const points = pts.map(tf);
    const centroid: Pt = [
      points.reduce((s, p) => s + p[0], 0) / points.length,
      points.reduce((s, p) => s + p[1], 0) / points.length,
    ];
    return { points, normal: rotN(n), shade, centroid };
  });
}

/** Fractures and a refraction streak inside the front face, in viewBox space. */
function innerLines(spec: CrystalSpec): { cracks: string[]; streak: string } {
  const { x, y, angle, scale, body } = spec;
  const rad = (angle * Math.PI) / 180;
  const tf = ([lx, ly]: Pt) =>
    `${(x + (lx * Math.cos(rad) - ly * Math.sin(rad)) * scale).toFixed(1)} ${(
      y +
      (lx * Math.sin(rad) + ly * Math.cos(rad)) * scale
    ).toFixed(1)}`;
  return {
    cracks: [
      `M${tf([-9, -body * 0.1])} L${tf([-3, -body * 0.78])}`,
      `M${tf([6, -body * 0.2])} L${tf([11, -body * 0.58])} L${tf([1, -body * 0.46])}`,
      `M${tf([-22, -body * 0.4])} L${tf([-16, -body * 0.66])}`,
    ],
    streak: `M${tf([-5, 0])} L${tf([-2, -body + 12])} L${tf([2, -body + 12])} L${tf([0, 0])} Z`,
  };
}

const toPoints = (pts: Pt[]) => pts.map(p => `${p[0].toFixed(2)},${p[1].toFixed(2)}`).join(" ");

/** Where sparkles may appear: crystal tips and upper corners. */
function sparkleAnchors(spec: CrystalSpec): Pt[] {
  const { x, y, angle, scale, body, tip } = spec;
  const rad = (angle * Math.PI) / 180;
  const tf = ([lx, ly]: Pt): Pt => [
    x + (lx * Math.cos(rad) - ly * Math.sin(rad)) * scale,
    y + (lx * Math.sin(rad) + ly * Math.cos(rad)) * scale,
  ];
  return [tf([2, -body - tip]), tf([-14, -body + 7]), tf([14, -body + 7]), tf([30, -body]), tf([-6, -body * 0.55])];
}

type Sparkle = { id: number; x: number; y: number; size: number; delay: number; rot: number };

// Default light: upper-left, a little in front of the card.
const REST_LIGHT: Vec3 = [40, -40, 150];

export const KrystalShowcase = ({ className = "" }: { className?: string }) => {
  const uid = useId().replace(/:/g, "");
  const svgRef = useRef<SVGSVGElement>(null);
  const hiRefs = useRef<(SVGPolygonElement | null)[]>([]);
  const shadowRefs = useRef<(SVGPolygonElement | null)[]>([]);
  const edgeRefs = useRef<(SVGPolygonElement | null)[]>([]);
  const hotspotRef = useRef<SVGCircleElement>(null);
  const innerRef = useRef<SVGGElement>(null);

  const [sparkles, setSparkles] = useState<Sparkle[]>([]);
  const [glint, setGlint] = useState(0);
  const sparkleId = useRef(0);

  const facets = useMemo(() => CLUSTER.flatMap(buildCrystal), []);
  const anchors = useMemo(() => CLUSTER.flatMap(sparkleAnchors), []);
  const inner = useMemo(() => CLUSTER.map(innerLines), []);

  // Light state lives in refs — the render loop mutates SVG attributes directly
  // so pointer movement never re-renders React.
  const light = useRef<Vec3>([...REST_LIGHT]);
  const target = useRef<Vec3>([...REST_LIGHT]);
  const hovering = useRef(false);
  const sweep = useRef<{ start: number; dur: number; from: Vec3; to: Vec3 } | null>(null);
  const raf = useRef<number | null>(null);
  const lastHoverSparkle = useRef(0);

  const applyLight = useCallback(
    (L: Vec3) => {
      const V: Vec3 = [0, 0, 1];
      facets.forEach((f, i) => {
        const ldir = normalize([L[0] - f.centroid[0], L[1] - f.centroid[1], L[2]]);
        const diff = Math.max(dot(f.normal, ldir), 0);
        const h = normalize([ldir[0] + V[0], ldir[1] + V[1], ldir[2] + V[2]]);
        const spec = Math.pow(Math.max(dot(f.normal, h), 0), 36);
        hiRefs.current[i]?.setAttribute("fill-opacity", Math.min(0.92, 0.04 + 0.22 * diff + 1.4 * spec).toFixed(3));
        shadowRefs.current[i]?.setAttribute("fill-opacity", (0.42 * (1 - diff)).toFixed(3));
        edgeRefs.current[i]?.setAttribute("stroke-opacity", Math.min(1, 0.12 + 1.1 * spec + 0.12 * diff).toFixed(3));
      });
      hotspotRef.current?.setAttribute("cx", L[0].toFixed(1));
      hotspotRef.current?.setAttribute("cy", L[1].toFixed(1));
      // Inner "refraction" lines drift against the light for a sense of depth.
      innerRef.current?.setAttribute(
        "transform",
        `translate(${(-(L[0] - VIEW_W / 2) * 0.035).toFixed(2)} ${(-(L[1] - VIEW_H / 2) * 0.035).toFixed(2)})`,
      );
    },
    [facets],
  );

  const tick = useCallback(
    (now: number) => {
      raf.current = null;
      const s = sweep.current;
      if (s) {
        const t = Math.min(1, (now - s.start) / s.dur);
        const k = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // easeInOutQuad
        target.current = [
          s.from[0] + (s.to[0] - s.from[0]) * k,
          s.from[1] + (s.to[1] - s.from[1]) * k,
          s.from[2] + (s.to[2] - s.from[2]) * k,
        ];
        if (t >= 1) {
          sweep.current = null;
          if (!hovering.current) target.current = [...REST_LIGHT];
        }
      }
      const L = light.current;
      const T = target.current;
      const ease = s ? 0.5 : 0.14;
      L[0] += (T[0] - L[0]) * ease;
      L[1] += (T[1] - L[1]) * ease;
      L[2] += (T[2] - L[2]) * ease;
      applyLight(L);
      const settled = Math.abs(T[0] - L[0]) + Math.abs(T[1] - L[1]) + Math.abs(T[2] - L[2]) < 0.3;
      if (sweep.current || !settled) raf.current = requestAnimationFrame(tick);
    },
    [applyLight],
  );

  const kick = useCallback(() => {
    if (raf.current == null) raf.current = requestAnimationFrame(tick);
  }, [tick]);

  const spawnSparkles = useCallback((points: Pt[], stagger = 110) => {
    const fresh = points.map((p, i) => ({
      id: ++sparkleId.current,
      x: p[0] + (Math.random() - 0.5) * 4,
      y: p[1] + (Math.random() - 0.5) * 4,
      size: 0.7 + Math.random() * 0.7,
      delay: i * stagger + Math.random() * 60,
      rot: Math.random() * 45,
    }));
    setSparkles(prev => [...prev.slice(-10), ...fresh]);
    const ids = new Set(fresh.map(f => f.id));
    const maxDelay = Math.max(...fresh.map(f => f.delay));
    window.setTimeout(() => setSparkles(prev => prev.filter(sp => !ids.has(sp.id))), maxDelay + 1100);
  }, []);

  // Pointer drives the light, anywhere over the parent card.
  useEffect(() => {
    const svg = svgRef.current;
    const host = svg?.parentElement;
    if (!svg || !host) return;

    const onMove = (ev: PointerEvent) => {
      const r = svg.getBoundingClientRect();
      const lx = ((ev.clientX - r.left) / r.width) * VIEW_W;
      const ly = ((ev.clientY - r.top) / r.height) * VIEW_H;
      hovering.current = true;
      if (!sweep.current) target.current = [lx, ly, 70];
      kick();

      // A glint where the light grazes a tip, throttled.
      const now = performance.now();
      if (now - lastHoverSparkle.current > 280 && Math.abs(ev.movementX) + Math.abs(ev.movementY) > 3) {
        let best: Pt | null = null;
        let bestD = 26;
        for (const a of anchors) {
          const d = Math.hypot(a[0] - lx, a[1] - ly);
          if (d < bestD) {
            bestD = d;
            best = a;
          }
        }
        if (best) {
          lastHoverSparkle.current = now;
          spawnSparkles([best], 0);
        }
      }
    };
    const onLeave = () => {
      hovering.current = false;
      if (!sweep.current) target.current = [...REST_LIGHT];
      kick();
    };

    host.addEventListener("pointermove", onMove);
    host.addEventListener("pointerleave", onLeave);
    applyLight(light.current);
    return () => {
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerleave", onLeave);
      if (raf.current != null) cancelAnimationFrame(raf.current);
      raf.current = null;
    };
  }, [anchors, applyLight, kick, spawnSparkles]);

  // Ambient glints on a random schedule.
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    let timer: number;
    const schedule = (first = false) => {
      const wait = first ? 1400 : 2500 + Math.random() * 3500;
      timer = window.setTimeout(() => {
        if (document.visibilityState === "visible") {
          // Sweep the light across the cluster unless the user is steering it.
          if (!hovering.current) {
            const fromLeft = Math.random() < 0.6;
            sweep.current = {
              start: performance.now(),
              dur: 900 + Math.random() * 400,
              from: fromLeft ? [-30, 10 + Math.random() * 40, 90] : [VIEW_W + 20, 20 + Math.random() * 40, 90],
              to: fromLeft ? [VIEW_W + 10, 60 + Math.random() * 60, 90] : [0, 80 + Math.random() * 50, 90],
            };
            kick();
          }
          setGlint(g => g + 1);
          const shuffled = [...anchors].sort(() => Math.random() - 0.5);
          spawnSparkles(shuffled.slice(0, 2 + Math.floor(Math.random() * 3)), 160);
        }
        schedule();
      }, wait);
    };
    schedule(true);
    return () => window.clearTimeout(timer);
  }, [anchors, kick, spawnSparkles]);

  const shadeFill: Record<Shade, string> = {
    dark: `url(#${uid}-dark)`,
    mid: `url(#${uid}-mid)`,
    light: `url(#${uid}-light)`,
  };

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
      preserveAspectRatio="xMaxYMax meet"
      aria-hidden="true"
      focusable="false"
      className={`krystal-showcase pointer-events-none select-none ${className}`}
    >
      <defs>
        <linearGradient id={`${uid}-dark`} x1="0" y1="0" x2="0.4" y2="1">
          <stop offset="0%" stopColor={GEM.mid} stopOpacity="0.85" />
          <stop offset="45%" stopColor={GEM.dark} stopOpacity="0.92" />
          <stop offset="100%" stopColor={GEM.deep} stopOpacity="0.97" />
        </linearGradient>
        <linearGradient id={`${uid}-mid`} x1="0" y1="0" x2="0.3" y2="1">
          <stop offset="0%" stopColor={GEM.bright} stopOpacity="0.92" />
          <stop offset="40%" stopColor={GEM.mid} stopOpacity="0.8" />
          <stop offset="100%" stopColor={GEM.deep} stopOpacity="0.95" />
        </linearGradient>
        <linearGradient id={`${uid}-light`} x1="0.2" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={GEM.pale} stopOpacity="0.95" />
          <stop offset="35%" stopColor={GEM.bright} stopOpacity="0.85" />
          <stop offset="100%" stopColor={GEM.dark} stopOpacity="0.92" />
        </linearGradient>
        {/* Thin-film dispersion along the edges — the "RTX" rim */}
        <linearGradient id={`${uid}-prism`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ff9ad5" />
          <stop offset="30%" stopColor="#fff4a8" />
          <stop offset="55%" stopColor={GEM.white} />
          <stop offset="75%" stopColor="#9ae6ff" />
          <stop offset="100%" stopColor="#c7a6ff" />
        </linearGradient>
        <radialGradient id={`${uid}-hotspot`}>
          <stop offset="0%" stopColor={GEM.white} stopOpacity="0.85" />
          <stop offset="35%" stopColor={GEM.pale} stopOpacity="0.35" />
          <stop offset="100%" stopColor={GEM.pale} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${uid}-aura`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0%" stopColor={GEM.glow} stopOpacity="0.45" />
          <stop offset="60%" stopColor={GEM.glow} stopOpacity="0.12" />
          <stop offset="100%" stopColor={GEM.glow} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${uid}-band`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor={GEM.white} stopOpacity="0" />
          <stop offset="45%" stopColor={GEM.white} stopOpacity="0.1" />
          <stop offset="50%" stopColor={GEM.white} stopOpacity="0.95" />
          <stop offset="55%" stopColor={GEM.white} stopOpacity="0.1" />
          <stop offset="100%" stopColor={GEM.white} stopOpacity="0" />
        </linearGradient>
        {/* Roots dissolve into the card (any background) so the cluster reads as emerging from the corner */}
        <linearGradient id={`${uid}-root`} x1="0" y1="0" x2="0" y2={VIEW_H} gradientUnits="userSpaceOnUse">
          <stop offset="50%" stopColor={GEM.white} stopOpacity="1" />
          <stop offset="100%" stopColor={GEM.white} stopOpacity="0.05" />
        </linearGradient>
        <mask id={`${uid}-fade`} maskUnits="userSpaceOnUse" x={-40} y={-40} width={VIEW_W + 80} height={VIEW_H + 80}>
          <rect x={-40} y={-40} width={VIEW_W + 80} height={VIEW_H + 80} fill={`url(#${uid}-root)`} />
        </mask>
        <clipPath id={`${uid}-clip`}>
          {facets.map((f, i) => (
            <polygon key={i} points={toPoints(f.points)} />
          ))}
        </clipPath>
        <filter id={`${uid}-soft`} x="-50%" y="-50%" width="200%" height="200%">
          {/* Teal halo keeps the white star visible on light cards too */}
          <feGaussianBlur in="SourceAlpha" stdDeviation="1.8" result="a" />
          <feFlood floodColor={GEM.mid} floodOpacity="0.9" />
          <feComposite in2="a" operator="in" result="halo" />
          <feGaussianBlur stdDeviation="1" result="b" />
          <feMerge>
            <feMergeNode in="halo" />
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      <g className="krystal-showcase__rise">
        {/* Ambient glow the cluster casts on the card */}
        <ellipse
          key={`aura-${glint}`}
          className="krystal-showcase__aura"
          cx={200}
          cy={150}
          rx={115}
          ry={75}
          fill={`url(#${uid}-aura)`}
        />

        <g mask={`url(#${uid}-fade)`}>
          {/* Base facets */}
          {facets.map((f, i) => (
            <polygon key={`b${i}`} points={toPoints(f.points)} fill={shadeFill[f.shade]} />
          ))}

          {/* Everything clipped to the crystal silhouette */}
          <g clipPath={`url(#${uid}-clip)`}>
            {/* Internal fractures / reflections, parallaxed against the light */}
            <g ref={innerRef}>
              {inner.map((c, i) => (
                <g key={i}>
                  <path d={c.streak} fill={GEM.white} opacity="0.16" />
                  <g stroke={GEM.white} strokeWidth="0.5" fill="none" opacity="0.3">
                    {c.cracks.map((d, j) => (
                      <path key={j} d={d} />
                    ))}
                  </g>
                </g>
              ))}
            </g>

            {/* Per-facet shadow + highlight, driven by the light */}
            {facets.map((f, i) => (
              <polygon
                key={`s${i}`}
                ref={el => {
                  shadowRefs.current[i] = el;
                }}
                points={toPoints(f.points)}
                fill={GEM.deep}
                fillOpacity="0.2"
              />
            ))}
            {facets.map((f, i) => (
              <polygon
                key={`h${i}`}
                ref={el => {
                  hiRefs.current[i] = el;
                }}
                points={toPoints(f.points)}
                fill={GEM.white}
                fillOpacity="0.1"
              />
            ))}

            {/* Moving specular hotspot */}
            <circle
              ref={hotspotRef}
              cx={REST_LIGHT[0]}
              cy={REST_LIGHT[1]}
              r="40"
              fill={`url(#${uid}-hotspot)`}
              style={{ mixBlendMode: "screen" }}
            />

            {/* Glint sweep band (restarts each glint) */}
            <rect
              key={`band-${glint}`}
              className="krystal-showcase__band"
              x={-80}
              y={-40}
              width={80}
              height={VIEW_H + 80}
              fill={`url(#${uid}-band)`}
            />
          </g>

          {/* Edges: faint glass bevel + dispersion rim that brightens with specular */}
          {facets.map((f, i) => (
            <polygon
              key={`e${i}`}
              ref={el => {
                edgeRefs.current[i] = el;
              }}
              points={toPoints(f.points)}
              fill="none"
              stroke={`url(#${uid}-prism)`}
              strokeWidth="0.55"
              strokeLinejoin="round"
              strokeOpacity="0.15"
            />
          ))}
        </g>

        {/* Sparkles */}
        {sparkles.map(s => (
          <g key={s.id} transform={`translate(${s.x.toFixed(1)} ${s.y.toFixed(1)}) rotate(${s.rot.toFixed(0)})`}>
            <g
              className="krystal-showcase__sparkle"
              style={{ animationDelay: `${s.delay}ms`, ["--s" as string]: s.size }}
              filter={`url(#${uid}-soft)`}
            >
              <path
                d="M0,-11 C0.6,-2.2 2.2,-0.6 11,0 C2.2,0.6 0.6,2.2 0,11 C-0.6,2.2 -2.2,0.6 -11,0 C-2.2,-0.6 -0.6,-2.2 0,-11Z"
                fill={GEM.white}
              />
              <path
                d="M0,-5 C0.4,-1 1,-0.4 5,0 C1,0.4 0.4,1 0,5 C-0.4,1 -1,0.4 -5,0 C-1,-0.4 -0.4,-1 0,-5Z"
                fill={GEM.white}
                transform="rotate(45)"
                opacity="0.7"
              />
              <circle r="1.6" fill={GEM.white} />
            </g>
          </g>
        ))}
      </g>
    </svg>
  );
};

export default KrystalShowcase;
