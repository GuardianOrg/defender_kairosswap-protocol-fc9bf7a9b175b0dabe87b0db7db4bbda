import { getAllPosts } from "./blog/listPosts";
import type { MetadataRoute } from "next";
import { ORDER_BOOK_ENABLED, ORDER_BOOK_PATH } from "~~/utils/orderBookFlag";
import { PLAYBOOK_SCHEDULED } from "~~/utils/quests/playbookSchedule";
import { baseUrl } from "~~/utils/scaffold-eth/getMetadata";

type ChangeFrequency = NonNullable<MetadataRoute.Sitemap[number]["changeFrequency"]>;
type Route = { path: string; changeFrequency: ChangeFrequency; priority: number };

const ROUTES: Route[] = [
  { path: "/", changeFrequency: "daily", priority: 1 },
  { path: "/learn", changeFrequency: "weekly", priority: 0.8 },
  { path: "/borrow", changeFrequency: "daily", priority: 0.9 },
  { path: "/carry", changeFrequency: "daily", priority: 0.8 },
  { path: "/predict", changeFrequency: "daily", priority: 0.8 },
  ...(ORDER_BOOK_ENABLED ? [{ path: ORDER_BOOK_PATH, changeFrequency: "daily" as const, priority: 0.8 }] : []),
  { path: "/get-started", changeFrequency: "weekly", priority: 0.8 },
  { path: "/markets", changeFrequency: "daily", priority: 0.9 },
  { path: "/reference-rates", changeFrequency: "daily", priority: 0.7 },
  { path: "/aave", changeFrequency: "daily", priority: 0.8 },
  { path: "/morpho", changeFrequency: "daily", priority: 0.8 },
  { path: "/earn", changeFrequency: "daily", priority: 0.9 },
  { path: "/portfolio", changeFrequency: "daily", priority: 0.8 },
  { path: "/leaderboard", changeFrequency: "daily", priority: 0.7 },
  ...(PLAYBOOK_SCHEDULED ? [{ path: "/quest", changeFrequency: "daily" as const, priority: 0.8 }] : []),
  { path: "/market/list", changeFrequency: "daily", priority: 0.7 },
  { path: "/vaults", changeFrequency: "daily", priority: 0.7 },
  { path: "/contact", changeFrequency: "monthly", priority: 0.4 },
  { path: "/careers", changeFrequency: "weekly", priority: 0.5 },
  { path: "/terms", changeFrequency: "yearly", priority: 0.3 },
  { path: "/privacy", changeFrequency: "yearly", priority: 0.3 },
  { path: "/blog", changeFrequency: "weekly", priority: 0.6 },
];

export default function sitemap(): MetadataRoute.Sitemap {
  const now = new Date();
  return [
    ...ROUTES.map(({ path, changeFrequency, priority }) => ({
      url: path === "/" ? baseUrl : `${baseUrl}${path}`,
      lastModified: now,
      changeFrequency,
      priority,
    })),
    ...getAllPosts().map(post => ({
      url: `${baseUrl}/blog/${post.slug}`,
      lastModified: new Date(post.metadata.date),
      changeFrequency: "monthly" as const,
      priority: 0.5,
    })),
  ];
}
