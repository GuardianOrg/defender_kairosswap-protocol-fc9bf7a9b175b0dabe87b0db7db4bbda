"use client";

import React from "react";

/**
 * Aurora theme page decorations — floating gradient orbs + noise texture.
 * Positioned fixed, pointer-events: none so they sit behind content.
 */
export const AuroraPageDecorations: React.FC = () => {
  return (
    <div className="aurora-deco" aria-hidden="true">
      <div className="aurora-orb aurora-orb--1" />
      <div className="aurora-orb aurora-orb--2" />
      <div className="aurora-orb aurora-orb--3" />
      <div className="aurora-noise" />
    </div>
  );
};
