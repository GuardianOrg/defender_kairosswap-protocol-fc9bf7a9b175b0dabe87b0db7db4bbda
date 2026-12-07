"use client";

import { type ReactNode, useRef, useSyncExternalStore } from "react";
import { motion, useScroll, useTransform } from "motion/react";

// Parallax runs from lg up. Below it (phones, tablets) every scroll frame would move the layer, and
// Safari repaints whatever it holds each time: for the hero that is three blurred orbs, which on an
// iPhone is enough to get the tab killed while scrolling.
const PARALLAX_QUERY = "(min-width: 1024px)";
const subscribeParallax = (listener: () => void) => {
  const mql = window.matchMedia(PARALLAX_QUERY);
  mql.addEventListener("change", listener);
  return () => mql.removeEventListener("change", listener);
};
const getParallax = () => window.matchMedia(PARALLAX_QUERY).matches;
// Off until the client knows the width, so phones never start following scroll. The server HTML is the
// same either way: at the progress it renders with (0), both output ranges below give the start offset.
const getServerParallax = () => false;

export default function ParallaxLayer({
  children,
  speed = -0.3,
  className,
}: {
  children: ReactNode;
  speed?: number;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const parallax = useSyncExternalStore(subscribeParallax, getParallax, getServerParallax);
  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ["start end", "end start"],
  });
  const start = speed * -100;
  // Without parallax the layer holds its start offset (what the server rendered), so it never moves and
  // scrolling writes no styles.
  const y = useTransform(scrollYProgress, [0, 1], [start, parallax ? speed * 100 : start]);

  return (
    <motion.div ref={ref} style={{ y }} className={className}>
      {children}
    </motion.div>
  );
}
