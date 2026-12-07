interface Orb {
  cx: string;
  cy: string;
  size: number;
  /** Any CSS colour; the defaults are theme tokens from globals.landing.css (`--l-orb-*`). */
  color1: string;
  color2?: string;
  delay?: number;
  duration?: number;
}

const defaultOrbs: Orb[] = [
  { cx: "10%", cy: "20%", size: 400, color1: "var(--l-orb-1)", delay: 0, duration: 8 },
  { cx: "70%", cy: "10%", size: 350, color1: "var(--l-orb-2)", delay: 2, duration: 10 },
  { cx: "45%", cy: "60%", size: 300, color1: "var(--l-orb-3)", delay: 4, duration: 12 },
];

/** Blurred ambient orbs behind a hero. Needs a `.landing-root` ancestor for the default colours. */
export default function OrbCluster({ orbs = defaultOrbs, className = "" }: { orbs?: Orb[]; className?: string }) {
  return (
    <div className={`landing-orb-cluster ${className}`} aria-hidden="true">
      {orbs.map((orb, i) => (
        <div
          key={i}
          className="landing-orb"
          style={{
            left: orb.cx,
            top: orb.cy,
            width: orb.size,
            height: orb.size,
            background: `radial-gradient(circle, ${orb.color1}, ${orb.color2 || "transparent"} 70%)`,
            animationDelay: `${orb.delay || 0}s`,
            animationDuration: `${orb.duration || 8}s`,
          }}
        />
      ))}
    </div>
  );
}
