import Image from "next/image";
import Link from "next/link";
import { getAuthor } from "./authors";
import { formatPostDate } from "./formatDate";
import { getAllPosts } from "./listPosts";

export default function BlogPage() {
  const posts = getAllPosts();

  return (
    <div className="max-w-3xl w-full mx-auto py-12 px-4">
      <h1 className="text-3xl font-bold mb-8">Blog</h1>
      <div className="space-y-4 sm:space-y-6">
        {posts.map(post => {
          const formattedDate = formatPostDate(post.metadata.date);

          return (
            <Link
              key={post.slug}
              href={`/blog/${post.slug}`}
              className="block p-4 sm:p-6 bg-base-200 max-lg:rounded-2xl max-lg:bg-base-content/[0.04] max-lg:active:bg-base-content/[0.08] transition-colors"
            >
              <h2 className="text-xl font-semibold mb-2">{post.metadata.title}</h2>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-base-content/60 mb-3">
                <Image
                  src={getAuthor(post.metadata.author).image}
                  alt={post.metadata.author}
                  width={24}
                  height={24}
                  className="rounded-full"
                />
                <span className="whitespace-nowrap">{post.metadata.author}</span>
                <span aria-hidden="true">&middot;</span>
                <span className="whitespace-nowrap">{formattedDate}</span>
              </div>
              <p className="text-base-content/80">{post.metadata.excerpt}</p>
              {post.metadata.tags?.length > 0 && (
                <div className="flex flex-wrap gap-2 mt-3">
                  {post.metadata.tags.map(tag => (
                    <span key={tag} className="badge badge-outline badge-sm">
                      {tag}
                    </span>
                  ))}
                </div>
              )}
            </Link>
          );
        })}
      </div>
    </div>
  );
}
