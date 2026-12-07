"use client";

import React, { useEffect, useRef } from "react";
import { BackedByAlliance } from "./shared/BackedByAlliance";
import { Novatrix } from "uvcanvas";

/**
 * Kairos v0 Hero
 * This is the ORIGINAL hero design - the classic Kairos look
 */
const KairosV0Hero: React.FC = () => {
  const shaderRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleResize = () => {
      if (shaderRef.current) {
        const shader = shaderRef.current;
        shader.style.opacity = "0";
        setTimeout(() => {
          shader.style.opacity = "1";
        }, 50);
      }
    };

    window.addEventListener("resize", handleResize);
    window.addEventListener("orientationchange", handleResize);
    setTimeout(handleResize, 100);

    return () => {
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("orientationchange", handleResize);
    };
  }, []);

  return (
    <div className="relative overflow-hidden">
      {/* Novatrix shader positioned within container */}
      <div
        ref={shaderRef}
        className="absolute inset-0 w-full h-full z-0 transition-opacity duration-100"
        style={{ minHeight: "100vh" }}
      >
        <Novatrix />
      </div>

      {/* Hero component positioned over shader */}
      <div className="relative bg-gradient-to-br from-primary/20 via-secondary/15 to-accent/20 border-b border-base-300 z-10">
        {/* Content Overlay */}
        <div className="relative z-20 container mx-auto px-4 py-8">
          <div className="flex flex-col lg:flex-row items-center justify-between gap-8">
            {/* Left Side - Title and CTAs */}
            <div className="flex-1 flex flex-col items-center justify-center space-y-16">
              <h1 className="glitch-title -mt-4 mb-0">
                <span style={{ letterSpacing: "-0.05em" }}>K</span>αιrόs
              </h1>
              <h2 className="text-white text-2xl -mt-4 mb-4 font-medium glow">Interest Rate Swap Markets</h2>
              <BackedByAlliance className="max-w-[160px]" />

              {/* Call to Action - Below title */}
              <div className="flex flex-col sm:flex-row gap-4 justify-center items-center mb-8">
                <a href="#markets" className="btn btn-primary btn-lg px-8">
                  Start Trading
                </a>
                <a href="https://docs.kairosswap.com" target="_blank" className="btn btn-secondary btn-lg px-8">
                  Learn More
                </a>
              </div>
            </div>

            {/* Right Side - Feature List */}
            <div className="flex-1 space-y-4">
              {/* Bet on Rate Movements */}
              <div className="flex items-center gap-3 bg-base-100/80 rounded-lg p-4 shadow-sm border border-base-300 hover:shadow-md transition-all duration-200">
                <div className="text-2xl">🎯</div>
                <div>
                  <span className="text-accent font-semibold">Bet</span>{" "}
                  <span className="text-base-content/80">on Rate Movements with High Leverage</span>
                </div>
              </div>

              {/* Hedge Interest Rate Risk */}
              <div className="flex items-center gap-3 bg-base-100/80 rounded-lg p-4 shadow-sm border border-base-300 hover:shadow-md transition-all duration-200">
                <div className="text-2xl">🛡️</div>
                <div>
                  <span className="text-primary font-semibold">Hedge</span>{" "}
                  <span className="text-base-content/80">Interest Rate Risk</span>
                </div>
              </div>

              {/* Maximize Yield */}
              <div className="flex items-center gap-3 bg-base-100/80 rounded-lg p-4 shadow-sm border border-base-300 hover:shadow-md transition-all duration-200">
                <div className="text-2xl">📈</div>
                <div>
                  <span className="text-accent font-semibold">Maximize</span>{" "}
                  <span className="text-base-content/80">Yield</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default KairosV0Hero;
