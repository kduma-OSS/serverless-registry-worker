/** Ids and limits of uploads (docs/api.md 6.4), for publishing and the storage of repositories. */

/** Lifetime of the presigned upload URLs: 10 minutes. */
export const UPLOAD_TTL_SECONDS = 600;

/**
 * The same for the files of a repository: 12 hours. An image has many large files, and a new
 * `init` cannot use what was uploaded after the last one, so with short-lived URLs a slow
 * connection would never finish. The times that follow, all counted from `init`:
 *
 * - 12 h: no further upload can start. One that has started may go on.
 * - 23 h: the upload can no longer be committed (`COMMIT_WINDOW_MS`).
 * - 24 h: the cron recovers it (`STAGING_MAX_AGE_MS`), and garbage collection may delete its
 *   objects (`GRACE_MS`).
 *
 * They must stay in this order. A URL that outlived the grace period could write an object that
 * was deleted a second time, when nothing keeps a record of it.
 */
export const REPOSITORY_UPLOAD_TTL_SECONDS = 12 * 60 * 60;

/** Upload ids: 26 characters of Crockford base32 (a ULID: 48-bit time, 80 random bits). */
export const UPLOAD_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Characters of an upload id that are its time. */
const TIME_LENGTH = 10;

/** Whether an upload began after a time, by its id alone; `false` for an id of another form. */
export function beganAfter(uploadId: string, time: Date): boolean {
  // The time part of ids sorts like the time.
  const timeOf = (id: string) => id.slice(0, TIME_LENGTH);
  return UPLOAD_ID_RE.test(uploadId) && timeOf(uploadId) > timeOf(newUploadId(time));
}

/** A new upload id: a ULID whose time part is `now`. */
export function newUploadId(now: Date): string {
  let time = Math.max(0, Math.floor(now.getTime()));
  let id = "";
  for (let i = 0; i < TIME_LENGTH; i++) {
    id = CROCKFORD[time % 32] + id;
    time = Math.floor(time / 32);
  }
  for (const byte of crypto.getRandomValues(new Uint8Array(16))) id += CROCKFORD[byte & 31];
  return id;
}
