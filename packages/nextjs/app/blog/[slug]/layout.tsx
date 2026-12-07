import { notFound } from "next/navigation";
import { getAuthor } from "../authors";
import { getPostBySlug } from "../listPosts";
import type { Metadata } from "next";
import { toJsonLdString } from "~~/utils/jsonLd";
import { baseUrl, defaultOgImagePath, defaultOgVideo, ogVideo } from "~~/utils/scaffold-eth/getMetadata";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;

  let metadata;
  try {
    ({ metadata } = getPostBySlug(slug));
  } catch {
    notFound();
  }
  // A cover's video only pairs with that cover; posts without a cover share the default card and its video.
  const videos = metadata.coverImage ? (metadata.coverVideo ? [ogVideo(metadata.coverVideo)] : []) : [defaultOgVideo];

  return {
    title: metadata.title,
    description: metadata.excerpt,
    openGraph: {
      title: `${metadata.title} | KairosSwap Blog`,
      description: metadata.excerpt,
      url: `${baseUrl}/blog/${slug}`,
      siteName: "KairosSwap",
      type: "article",
      publishedTime: metadata.date,
      authors: [metadata.author],
      images: [{ url: metadata.coverImage ? `${baseUrl}${metadata.coverImage}` : `${baseUrl}${defaultOgImagePath}` }],
      videos,
    },
    twitter: {
      card: "summary_large_image",
      title: `${metadata.title} | KairosSwap Blog`,
      description: metadata.excerpt,
      images: [metadata.coverImage ? `${baseUrl}${metadata.coverImage}` : `${baseUrl}${defaultOgImagePath}`],
    },
  };
}

const BlogPostLayout = async ({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ slug: string }>;
}) => {
  const { slug } = await params;
  let post;
  try {
    post = getPostBySlug(slug);
  } catch {
    return <>{children}</>;
  }
  const author = getAuthor(post.metadata.author);
  const articleJsonLd = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: post.metadata.title,
    description: post.metadata.excerpt,
    datePublished: post.metadata.date,
    author: { "@type": author.type === "organization" ? "Organization" : "Person", name: author.name },
    publisher: { "@type": "Organization", name: "KairosSwap", url: baseUrl },
    mainEntityOfPage: `${baseUrl}/blog/${slug}`,
    image: post.metadata.coverImage ? `${baseUrl}${post.metadata.coverImage}` : `${baseUrl}${defaultOgImagePath}`,
  };
  return (
    <>
      <script type="application/ld+json">{toJsonLdString(articleJsonLd)}</script>
      {children}
    </>
  );
};

export default BlogPostLayout;
