/** Version of this Worker. The release script keeps it equal to `package.json`. */
export const VERSION = "0.6.2";

/** Oldest `sreg` CLI version this Worker supports (`X-Min-Client-Version`). */
export const MIN_CLIENT_VERSION = "0.1.0";

/**
 * First `sreg` release that knows the ecosystem `oci`. Older ones are not locked out, but see
 * nothing of it (`core/clientFilter.ts`).
 */
export const OCI_CLIENT_VERSION = "0.7.0";

/** Data schema version this Worker expects in KV (`schema_version`). */
export const SCHEMA_VERSION = 6;
