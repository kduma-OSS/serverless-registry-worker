/** Ids and limits of uploads (docs/api.md 6.4), for publishing and the storage of repositories. */

/** Lifetime of the presigned upload URLs: 10 minutes. */
export const UPLOAD_TTL_SECONDS = 600;

/** Upload ids: 26 characters of Crockford base32 (a ULID: 48-bit time, 80 random bits). */
export const UPLOAD_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A new upload id: a ULID whose time part is `now`. */
export function newUploadId(now: Date): string {
  let time = Math.max(0, Math.floor(now.getTime()));
  let id = "";
  for (let i = 0; i < 10; i++) {
    id = CROCKFORD[time % 32] + id;
    time = Math.floor(time / 32);
  }
  for (const byte of crypto.getRandomValues(new Uint8Array(16))) id += CROCKFORD[byte & 31];
  return id;
}
