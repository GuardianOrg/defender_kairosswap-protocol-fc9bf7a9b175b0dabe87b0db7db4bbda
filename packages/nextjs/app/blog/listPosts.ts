import fs from "fs";
import matter from "gray-matter";
import path from "path";

export interface PostMetadata {
  title: string;
  date: string;
  author: string;
  excerpt: string;
  tags: string[];
  coverImage?: string;
  /** og:video twin of coverImage (MP4 under public/, rendered by scripts/og-video/render.mjs). */
  coverVideo?: string;
  /** Hidden on prod (list, sitemap, direct URL) until removed; still visible on dev/preview. */
  draft?: boolean;
}

/** Drafts are visible everywhere except prod builds, so staged posts can be previewed on dev. */
export const isPostVisible = (metadata: PostMetadata) => !metadata.draft || process.env.NEXT_PUBLIC_ENV !== "prod";

const postsDirectory = path.join(process.cwd(), "app/blog/posts");

function readPost(slug: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(slug)) {
    throw new Error("Invalid slug");
  }
  const filePath = path.join(postsDirectory, `${slug}.md`);
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(postsDirectory + path.sep)) {
    throw new Error("Invalid slug");
  }
  const fileContents = fs.readFileSync(filePath, "utf8");
  const { data, content } = matter(fileContents);

  return {
    slug,
    metadata: data as PostMetadata,
    content,
  };
}

/** Throws for unknown slugs and for drafts hidden on prod, so every consumer 404s consistently. */
export function getPostBySlug(slug: string) {
  const post = readPost(slug);
  if (!isPostVisible(post.metadata)) {
    throw new Error("Post not visible");
  }
  return post;
}

export function getAllPosts() {
  const files = fs.readdirSync(postsDirectory);
  return files
    .filter(file => file.endsWith(".md"))
    .map(file => {
      const slug = file.replace(".md", "");
      return readPost(slug);
    })
    .filter(post => isPostVisible(post.metadata))
    .sort((a, b) => new Date(b.metadata.date).getTime() - new Date(a.metadata.date).getTime());
}
