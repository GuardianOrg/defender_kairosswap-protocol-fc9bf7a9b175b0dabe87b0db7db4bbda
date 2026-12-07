"use client";

import { useTheme } from "next-themes";

/* eslint-disable @next/next/no-img-element */

interface BackedByAllianceProps {
  className?: string;
}

export const BackedByAlliance: React.FC<BackedByAllianceProps> = ({ className = "" }) => {
  const { resolvedTheme } = useTheme();
  const darkMode = resolvedTheme === "dark";
  const allianceKairos = "https://alliance.xyz/companies/kairos";

  return (
    <a
      className={className || "max-w-[200px]"}
      href={allianceKairos}
      target="_blank"
      rel="noopener noreferrer"
      style={{ display: "inline-flex", flexDirection: "column", alignItems: "center", gap: 2, textDecoration: "none" }}
    >
      <span
        style={{
          fontSize: 9,
          fontWeight: 500,
          letterSpacing: "0.08em",
          textTransform: "uppercase" as const,
          opacity: 0.5,
          color: darkMode ? "#fff" : "#000",
        }}
      >
        Backed by
      </span>
      <img
        src="/alliance.svg"
        alt="Alliance"
        style={{
          width: "100%",
          height: "auto",
          filter: darkMode ? "invert(1)" : "none",
        }}
      />
    </a>
  );
};
