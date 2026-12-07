/**
 * Centralized Theme Configuration
 *
 * This file defines all theme palettes for the Kairos Protocol.
 * To change the entire vibe, swap the `currentTheme` value or
 * modify the palette values here.
 *
 * These values should match the CSS variables in globals.css
 * for consistency between JS and CSS contexts.
 */

export const palettes = {
  // Kairos v0 theme (cyan) - the original design
  "kairos-v0": {
    name: "Kairos v0",
    // Primary colors
    primary: "#00b4d8",
    primaryDark: "#5decf0",
    primaryContent: "#ffffff",
    primaryContentDark: "#000000",

    // Accent (same as primary in this theme)
    accent: "#00b4d8",
    accentDark: "#5decf0",

    // Secondary
    secondary: "#f8f9fa",
    secondaryDark: "#374151",
    secondaryContent: "#212638",
    secondaryContentDark: "#f8f9fa",

    // Neutral
    neutral: "#212638",
    neutralDark: "#f8f9fa",

    // Base (background shades)
    base100: "#ffffff",
    base100Dark: "#000000",
    base200: "#fafafa",
    base200Dark: "#0a0a0a",
    base300: "#f5f5f5",
    base300Dark: "#141414",
    baseContent: "#212638",
    baseContentDark: "#f8f9fa",

    // Status colors (same for light/dark)
    success: "#34eeb6",
    warning: "#ffcf72",
    error: "#ff8863",
    info: "#00b4d8",
    infoDark: "#5decf0",

    // Chart/visualization colors
    chart1: "#00b4d8",
    chart2: "#34eeb6",
    chart3: "#838bed",
    chart4: "#FBBF24",
  },

  // Blueprint theme - architectural technical
  blueprint: {
    name: "Blueprint",
    primary: "#1A6ACA",
    primaryDark: "#5AC8FA",
    primaryContent: "#ffffff",
    primaryContentDark: "#0B1A3A",
    accent: "#1A6ACA",
    accentDark: "#5AC8FA",
    secondary: "#2A9A5A",
    secondaryDark: "#4AE68C",
    secondaryContent: "#ffffff",
    secondaryContentDark: "#0B1A3A",
    neutral: "#142850",
    neutralDark: "#c8e6ff",
    base100: "#EEF2F8",
    base100Dark: "#0B1A3A",
    base200: "#dde4f0",
    base200Dark: "#0f2244",
    base300: "#ccd6e8",
    base300Dark: "#142e55",
    baseContent: "#142850",
    baseContentDark: "#c8e6ff",
    success: "#2A9A5A",
    successDark: "#4AE68C",
    warning: "#B88A20",
    warningDark: "#FFD666",
    error: "#cc3333",
    errorDark: "#ff6666",
    info: "#1A6ACA",
    infoDark: "#5AC8FA",
    chart1: "#5AC8FA",
    chart2: "#4AE68C",
    chart3: "#FFD666",
    chart4: "#C9A0FF",
  },

  // Aurora theme - modern gradient fintech
  aurora: {
    name: "Aurora",
    primary: "#00C9A7",
    primaryDark: "#00ffc8",
    primaryContent: "#08090E",
    primaryContentDark: "#08090E",
    accent: "#00A3E0",
    accentDark: "#00d4ff",
    secondary: "#00A3E0",
    secondaryDark: "#00d4ff",
    secondaryContent: "#ffffff",
    secondaryContentDark: "#08090E",
    neutral: "#1F2937",
    neutralDark: "#E2E8F0",
    base100: "#F7F7FA",
    base100Dark: "#08090E",
    base200: "#EDEDF2",
    base200Dark: "#0E1018",
    base300: "#E0E0E8",
    base300Dark: "#161822",
    baseContent: "#0F1117",
    baseContentDark: "rgba(255,255,255,0.95)",
    success: "#10B981",
    successDark: "#34D399",
    warning: "#F59E0B",
    warningDark: "#FBBF24",
    error: "#EF4444",
    errorDark: "#F87171",
    info: "#00A3E0",
    infoDark: "#00d4ff",
    chart1: "#00ffc8",
    chart2: "#00d4ff",
    chart3: "#FBBF24",
    chart4: "#D8B4FE",
    // Light-mode chart inks: the bright cyan/blue palette washes out on the
    // light base100, so light-mode charts swap to these.
    chartInkLight: "#0F1117",
    chartMutedLight: "#6B7280",
  },
} as const;

// Active theme - change this to swap the entire color scheme
// Note: This is used for JS contexts (charts, canvas). CSS theming is handled
// by the data-style-theme attribute on the document element.
//
// === Theming is currently locked to "aurora" ===
// The runtime theme switcher and the Hero/Header/PageDecorations branches were
// removed. <html data-style-theme="aurora"> is pinned in app/layout.tsx and
// never changes. The "blueprint" and "kairos-v0" palette entries below are
// dormant; their CSS files (globals.blueprint.css, globals.kairos-v0.css) and
// component variants (heroes/Blueprint, heroes/KairosV0Hero, headers/Blueprint*,
// headers/Default*, pageDecorations/Blueprint*) remain on disk but unused.
//
// To revive multi-theme switching:
// 1. Re-import the dormant CSS files in app/layout.tsx.
// 2. Recreate hooks/useStyleTheme.ts (returns a StyleTheme from localStorage +
//    data-style-theme attribute via MutationObserver).
// 3. Recreate components/StyleThemeSwitcher.tsx and mount it in Footer.tsx.
// 4. Restore the switch statements in components/{Hero,Header,PageDecorations}.tsx
//    to route to the dormant variants.
// 5. Restore the theme-aware className suffixes and isBlueprint branches in
//    components/RateChartWidget.tsx.
// 6. Remove the hardcoded data-style-theme="aurora" attribute from layout.tsx.
// 7. kairos-v0's Audiowide font: load it with next/font/google in layout.tsx (self-hosted at
//    build time). Never @import it from fonts.googleapis.com: that leaks visitor IPs to Google,
//    and the CSP in next.config.ts no longer allows it.
export const currentThemeName = "aurora" as keyof typeof palettes;
export const currentTheme = palettes[currentThemeName];

// Type exports for TypeScript consumers
export type ThemePalette = (typeof palettes)[keyof typeof palettes];
export type ThemeName = keyof typeof palettes;

// Semantic color helpers for JS contexts (charts, canvas, etc.)
export const semanticColors = {
  positive: currentTheme.success,
  negative: currentTheme.error,
  neutral: currentTheme.baseContent,
  primary: currentTheme.primary,
  primaryDark: currentTheme.primaryDark,
} as const;

// Chart colors for Recharts and similar
export const chartColors = {
  variableRate: currentTheme.chart1,
  fixedRate: currentTheme.chart2,
  referenceLine: currentTheme.chart3,
  premium: currentTheme.chart4,
} as const;

// Theme-aware chart colors (call with active theme name)
export const getChartColors = (theme: ThemeName) => {
  const p = palettes[theme];
  return {
    variableRate: p.chart1,
    fixedRate: p.chart2,
    referenceLine: p.chart3,
    premium: p.chart4,
  };
};

// Helper to get palette by name
export const getPalette = (name: ThemeName): ThemePalette => palettes[name];
