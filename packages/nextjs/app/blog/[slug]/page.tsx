import { notFound } from "next/navigation";
import { type PostMetadata, getAllPosts, getPostBySlug } from "../listPosts";
import BlogPost from "~~/components/BlogPost";

export default async function BlogPostPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;

  let metadata: PostMetadata;
  let content: string;
  try {
    ({ metadata, content } = getPostBySlug(slug));
  } catch {
    notFound();
  }

  return <BlogPost metadata={metadata} content={content} />;
}

export async function generateStaticParams() {
  const posts = getAllPosts();
  return posts.map(post => ({ slug: post.slug }));
}
