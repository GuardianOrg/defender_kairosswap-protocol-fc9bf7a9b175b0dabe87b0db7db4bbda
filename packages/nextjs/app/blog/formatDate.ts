// Date-only frontmatter ("2026-08-04") parses as UTC midnight, which renders as the
// previous day in any timezone behind UTC. Anchor it to local midnight instead.
export function formatPostDate(date: string): string {
  const parsed = new Date(/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T00:00:00` : date);
  return parsed.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}
