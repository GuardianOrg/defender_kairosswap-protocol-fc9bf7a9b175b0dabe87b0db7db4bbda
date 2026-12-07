/**
 * S3-backed triage store.
 *
 * The whole triage overlay is one JSON object (`Record<issueId, TriageEntry>`) in S3.
 * Concurrent triagers race, so writes use S3 conditional puts (If-Match on the read ETag,
 * If-None-Match:* for the first create) with bounded retry. A caller that still loses the
 * race after the retries gets a ConflictError → 409; the board's 15s poll reconverges.
 */

import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

const REGION = "us-east-1";
const MAX_ATTEMPTS = 4;

export interface TriageComment {
  author: string;
  text: string;
  at: string;
}

export interface TriageEntry {
  status: "open" | "resolved" | "accepted";
  prLink?: string;
  at: string;
  by?: string;
  comments?: TriageComment[];
}

export type TriageMap = Record<string, TriageEntry>;

export class ConflictError extends Error {
  constructor() {
    super("conflicting concurrent write");
    this.name = "ConflictError";
  }
}

/** S3 surfaces the precondition failure as this code (or a 412 status). */
function isPreconditionFailure(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "PreconditionFailed" || e?.$metadata?.httpStatusCode === 412;
}

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

export class TriageStore {
  constructor(
    private bucket: string,
    private key: string,
    private client: S3Client = new S3Client({ region: REGION }),
    // Deterministic in tests; small jittered backoff in prod.
    private backoff: (attempt: number) => Promise<void> = a => new Promise(r => setTimeout(r, a * 25 + Math.random() * 25)),
  ) {}

  /** Read the map + its current ETag (etag null when the object does not exist yet). */
  private async read(): Promise<{ map: TriageMap; etag: string | null }> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key }));
      const body = await res.Body!.transformToString();
      const map = body.trim() ? (JSON.parse(body) as TriageMap) : {};
      return { map, etag: res.ETag ?? null };
    } catch (err) {
      if (isNotFound(err)) return { map: {}, etag: null };
      throw err;
    }
  }

  async getAll(): Promise<TriageMap> {
    return (await this.read()).map;
  }

  /**
   * Read-modify-write: `mutate` edits the map in place and returns a caller result. The
   * result is returned only if the conditional put commits. Retries on precondition
   * failure, then throws ConflictError.
   */
  async transact<T>(mutate: (map: TriageMap) => T): Promise<T> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const { map, etag } = await this.read();
      const result = mutate(map);
      try {
        await this.client.send(
          new PutObjectCommand({
            Bucket: this.bucket,
            Key: this.key,
            Body: JSON.stringify(map),
            ContentType: "application/json",
            ...(etag ? { IfMatch: etag } : { IfNoneMatch: "*" }),
          }),
        );
        return result;
      } catch (err) {
        if (isPreconditionFailure(err) && attempt < MAX_ATTEMPTS) {
          await this.backoff(attempt);
          continue;
        }
        if (isPreconditionFailure(err)) throw new ConflictError();
        throw err;
      }
    }
    throw new ConflictError();
  }
}
