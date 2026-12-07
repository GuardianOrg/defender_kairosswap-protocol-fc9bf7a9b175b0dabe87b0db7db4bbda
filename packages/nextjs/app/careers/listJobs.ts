// lib/jobs.ts
import fs from "fs";
import matter from "gray-matter";
import path from "path";

const jobsDirectory = path.join(process.cwd(), "app/careers/markdown");

export function getJobBySlug(slug: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(slug)) {
    throw new Error("Invalid slug");
  }
  const filePath = path.join(jobsDirectory, `${slug}.md`);
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(jobsDirectory + path.sep)) {
    throw new Error("Invalid slug");
  }
  const fileContents = fs.readFileSync(filePath, "utf8");
  const { data, content } = matter(fileContents);

  return {
    slug,
    metadata: data,
    content,
  };
}

export function getAllJobs() {
  const files = fs.readdirSync(jobsDirectory);
  return files
    .filter(file => file.endsWith(".md"))
    .map(file => {
      const slug = file.replace(".md", "");
      return getJobBySlug(slug);
    });
}
