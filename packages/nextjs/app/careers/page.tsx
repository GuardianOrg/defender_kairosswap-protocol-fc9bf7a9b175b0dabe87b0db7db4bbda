// app/jobs/page.tsx
import Link from "next/link";
import { getAllJobs } from "./listJobs";

export default function JobsPage() {
  const jobs = getAllJobs();

  return (
    <div className="max-w-3xl w-full mx-auto py-12 px-4">
      <h1 className="text-3xl font-bold mb-8">Open Positions</h1>
      <div className="space-y-6">
        {jobs.map(job => (
          <Link
            key={job.slug}
            href={`/careers/${job.slug}`}
            className="block p-4 sm:p-6 border rounded-lg hover:border-gray-400 active:bg-base-content/[0.04] transition"
          >
            <h2 className="text-xl font-semibold mb-2">{job.metadata.title}</h2>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-base-content/60 [&>span+span]:before:content-['•'] [&>span+span]:before:mr-3">
              <span>{job.metadata.location}</span>
              <span>{job.metadata.type}</span>
              <span>{job.metadata.salary}</span>
              <span>{job.metadata.equity} equity + token grant</span>
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
