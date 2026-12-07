import { getAllJobs, getJobBySlug } from "../listJobs";
import JobPost from "~~/components/JobPost";

export default async function JobPage({ params }: { params: Promise<{ role: string }> }) {
  const { role } = await params;
  const { metadata, content } = getJobBySlug(role);

  // Ensure metadata has all required JobMetadata properties
  const jobMetadata = {
    title: metadata.title ?? "",
    location: metadata.location ?? "",
    type: metadata.type ?? "",
    salary: metadata.salary ?? "",
    equity: metadata.equity ?? "",
    ...metadata,
  };

  return <JobPost metadata={jobMetadata} content={content} />;
}

export async function generateStaticParams() {
  const jobs = getAllJobs();
  return jobs.map(job => ({ role: job.slug }));
}
