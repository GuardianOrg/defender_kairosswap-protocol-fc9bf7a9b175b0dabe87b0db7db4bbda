/**
 * Viper mascot — an ORIGINAL, minimal probe-droid silhouette (a hovering sensor head
 * with dangling articulated legs). Drawn from scratch as geometry, not a reproduction
 * of any photo. Uses `currentColor` so it inherits the surrounding text color.
 */
export function ProbeDroid({ size = 22, class: cls = "" }: { size?: number; class?: string }) {
  return (
    <svg class={cls} width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      {/* antennae */}
      <path d="M13 5V2M19 5V2" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
      {/* sensor head dome */}
      <path d="M9 11c0-3.9 3-6 7-6s7 2.1 7 6v1H9z" fill="currentColor" />
      {/* sensor eyes (negative dots) */}
      <circle cx="13" cy="9" r="1.1" fill="var(--bg, #0b1a3a)" />
      <circle cx="16.6" cy="9.3" r="1.5" fill="var(--bg, #0b1a3a)" />
      <circle cx="20" cy="9" r="0.9" fill="var(--bg, #0b1a3a)" />
      {/* body disc */}
      <rect x="7" y="12.4" width="18" height="3.3" rx="1.5" fill="currentColor" />
      {/* three articulated legs */}
      <path d="M11 15.7 6 22l-3 4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
      <path d="M16 15.7V24l-1.4 4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
      <path d="M21 15.7 26 22l3 4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
      {/* claw tips */}
      <path d="M3 26l-1.6 1M3 26l1 1.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
      <path d="M14.6 28l-1.4 1M14.6 28l1.4 1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
      <path d="M29 26l1.6 1M29 26l-1 1.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
    </svg>
  );
}
