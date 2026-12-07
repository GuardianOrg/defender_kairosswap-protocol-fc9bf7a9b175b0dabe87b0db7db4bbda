import Image from "next/image";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { getAuthor } from "~~/app/blog/authors";
import { formatPostDate } from "~~/app/blog/formatDate";
import { PostMetadata } from "~~/app/blog/listPosts";

// Bare glyph links get a 32px hit area on touch layouts without moving the glyph.
const socialLinkClass =
  "hover:text-primary max-lg:inline-flex max-lg:items-center max-lg:justify-center max-lg:min-w-8 max-lg:min-h-8 max-lg:-my-1.5";

interface BlogPostProps {
  metadata: PostMetadata;
  content: string;
}

export default function BlogPost({ metadata, content }: BlogPostProps) {
  const author = getAuthor(metadata.author);
  const formattedDate = formatPostDate(metadata.date);

  return (
    <article className="max-w-3xl w-full mx-auto py-12 px-4">
      <header className="mb-8">
        <Link href="/blog" className="text-sm text-base-content/60 hover:text-primary transition-colors mb-4 block">
          &larr; Back to Blog
        </Link>
        <h1 className="text-3xl font-bold mb-4">{metadata.title}</h1>
        <div className="flex items-center gap-3 text-sm text-base-content/60 mb-4">
          <Image src={author.image} alt={author.name} width={32} height={32} className="rounded-full" />
          <div className="flex flex-col">
            <div className="flex items-center gap-2 max-lg:gap-1">
              <span className="max-lg:mr-1">{author.name}</span>
              {author.socials?.x && (
                <a
                  href={author.socials.x}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${author.name} on X`}
                  className={socialLinkClass}
                >
                  𝕏
                </a>
              )}
              {author.socials?.linkedin && (
                <a
                  href={author.socials.linkedin}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${author.name} on LinkedIn`}
                  className={socialLinkClass}
                >
                  in
                </a>
              )}
              {author.socials?.email && (
                <a
                  href={`mailto:${author.socials.email}`}
                  aria-label={`Email ${author.name}`}
                  className={socialLinkClass}
                >
                  @
                </a>
              )}
            </div>
            <span>{formattedDate}</span>
          </div>
        </div>
        {metadata.tags?.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {metadata.tags.map(tag => (
              <span key={tag} className="badge badge-outline badge-sm">
                {tag}
              </span>
            ))}
          </div>
        )}
      </header>
      {metadata.coverImage && (
        <div className="relative w-full aspect-[2/1] mb-8 overflow-hidden">
          <Image
            src={metadata.coverImage}
            alt={metadata.title}
            fill
            sizes="(max-width: 768px) 100vw, 768px"
            className="object-cover"
            priority
          />
        </div>
      )}
      <div className="prose sm:prose-lg max-w-none [&_:not(pre)>code]:[overflow-wrap:anywhere]">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            // Keep wide tables from forcing the page to scroll horizontally on mobile. Below sm the
            // scroller runs to the screen edges, so a clipped column reads as "swipe for more".
            // A link titled "cta" (`[Label](/path "cta")`) renders as a call-to-action button.
            a: ({ href, title, children }) =>
              title === "cta" && href ? (
                <Link href={href} className="not-prose btn btn-primary">
                  {children}
                </Link>
              ) : (
                <a href={href} title={title}>
                  {children}
                </a>
              ),
            table: ({ children }) => (
              <div className="overflow-x-auto max-sm:-mx-4 max-sm:px-4">
                <table>{children}</table>
              </div>
            ),
          }}
        >
          {content}
        </ReactMarkdown>
      </div>
    </article>
  );
}
