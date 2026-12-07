"use client";

import { useRef } from "react";
import { motion, useInView } from "motion/react";

const cases = [
  {
    title: "Speculate on Rate Movements",
    description:
      "Go long or short on any rate with leverage. If you think lending rates are going up, take a position and profit from the move.",
    accent: "#00ffc8",
    icon: (
      <svg width="40" height="40" viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <path
          d="M 6,32 L 16,18 L 24,24 L 34,8"
          stroke="#00ffc8"
          strokeWidth="2"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <polyline
          points="28,8 34,8 34,14"
          stroke="#00ffc8"
          strokeWidth="2"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    title: "Hedge Fixed-Rate Lending",
    description:
      "Offer fixed-rate loans on protocols like Morpho Midnight and use Kairos to capture the upside if rates later rise.",
    accent: "#00A3E0",
    icon: (
      <svg width="40" height="40" viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <path
          d="M 20,4 L 34,12 V 24 C 34,32 20,38 20,38 C 20,38 6,32 6,24 V 12 Z"
          stroke="#00A3E0"
          strokeWidth="1.5"
          fill="none"
        />
        <polyline
          points="14,20 18,24 26,16"
          stroke="#00A3E0"
          strokeWidth="2"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    title: "Lock In Predictable Yield",
    description:
      "Convert variable lending income to a fixed rate. Know exactly what you'll earn regardless of market conditions.",
    accent: "#4AE68C",
    icon: (
      <svg width="40" height="40" viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <rect x="12" y="18" width="16" height="16" rx="3" stroke="#4AE68C" strokeWidth="1.5" />
        <path
          d="M 15,18 V 13 a 5,5 0 0 1 10,0 V 18"
          stroke="#4AE68C"
          strokeWidth="1.5"
          fill="none"
          strokeLinecap="round"
        />
        <circle cx="20" cy="25" r="2.25" stroke="#4AE68C" strokeWidth="1.5" fill="none" />
        <line x1="20" y1="27.25" x2="20" y2="30" stroke="#4AE68C" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    ),
  },
];

const rowVariants = {
  hidden: { opacity: 0, y: 24 },
  visible: { opacity: 1, y: 0 },
};

export default function LandingUseCases() {
  const ref = useRef<HTMLDivElement>(null);
  const isInView = useInView(ref, { once: true, margin: "-80px" });

  return (
    <section className="landing-section" aria-labelledby="landing-usecases-title">
      <div className="landing-section__inner">
        <div className="landing-section__header landing-section__header--left">
          <h2 id="landing-usecases-title" className="landing-h2">
            Built for <em>Every Strategy</em>
          </h2>
        </div>

        <motion.div
          ref={ref}
          className="landing-usecase-rows"
          initial="hidden"
          animate={isInView ? "visible" : "hidden"}
          variants={{ visible: { transition: { staggerChildren: 0.15 } } }}
        >
          {cases.map((c, i) => (
            <motion.div
              key={i}
              className="landing-usecase-row"
              variants={rowVariants}
              transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
              style={{ "--uc-accent": c.accent } as React.CSSProperties}
            >
              <div className="landing-usecase-row__icon">{c.icon}</div>
              <div className="landing-usecase-row__body">
                <h3 className="landing-usecase-row__title">{c.title}</h3>
                <p className="landing-usecase-row__desc">{c.description}</p>
              </div>
            </motion.div>
          ))}
        </motion.div>
      </div>
    </section>
  );
}
