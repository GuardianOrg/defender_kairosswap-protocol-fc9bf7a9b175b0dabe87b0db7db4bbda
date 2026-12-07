// components/JobPost.tsx
import ReactMarkdown from "react-markdown";

interface JobMetadata {
  title: string;
  location: string;
  type: string;
  salary: string;
  equity: string;
}

interface JobPostProps {
  metadata: JobMetadata;
  content: string;
}

export default function JobPost({ metadata, content }: JobPostProps) {
  const subject = encodeURIComponent(`Application: ${metadata.title}`);
  const mailtoLink = `mailto:jobs@kairosswap.com?subject=${subject}`;

  return (
    <article className="max-w-3xl w-full mx-auto py-12 px-4">
      <header className="mb-8">
        <h1 className="text-3xl font-bold mb-4">{metadata.title}</h1>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-base-content/60 mb-6 [&>span+span]:before:content-['•'] [&>span+span]:before:mr-4">
          <span>{metadata.location}</span>
          <span>{metadata.type}</span>
          <span>{metadata.salary}</span>
          <span>{metadata.equity}</span>
        </div>

        <a
          href={mailtoLink}
          target="_blank"
          rel="noopener noreferrer"
          className="btn btn-primary max-sm:w-full max-sm:min-h-[50px]"
        >
          Apply for this role
        </a>
      </header>
      <div className="prose sm:prose-lg [&_:not(pre)>code]:[overflow-wrap:anywhere]">
        <ReactMarkdown>{content}</ReactMarkdown>
      </div>
      <footer className="mt-12 pt-8 border-t">
        <a
          href={mailtoLink}
          target="_blank"
          rel="noopener noreferrer"
          className="btn btn-primary max-sm:w-full max-sm:min-h-[50px]"
        >
          Apply for this role
        </a>
      </footer>
    </article>
  );
}
