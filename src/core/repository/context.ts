/** The context in which a request or the cron works with a repository. */

import type { Adapter } from "../../adapters/types";
import { newUploadId } from "../upload";
import type { RepoContext } from "./state";

/** Simultaneous R2 operations; a Worker invocation may have six connections open. */
const CONCURRENCY = 6;

export function repositoryContext(
  bucket: R2Bucket,
  adapter: Adapter,
  name: string,
  now: Date,
): RepoContext {
  return {
    bucket,
    adapter,
    name,
    now,
    newId: () => newUploadId(now),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    concurrency: CONCURRENCY,
  };
}
