/** Bindings, variables and secrets available to the Worker. */
export interface Env {
  /** Credentials, the `gh-repo:` index, `schema_version` and short-lived caches. */
  AUTH: KVNamespace;
  /** Archives, version manifests and generated indexes. */
  R2_BUCKET: R2Bucket;
  /** Workers Static Assets (`./public`). */
  ASSETS: Fetcher;

  /** Full public address of the registry, e.g. `https://packages.example.com`. */
  PUBLIC_URL?: string;
  /** R2 S3 API access key ID used for presigning (secret). */
  S3_ACCESS_KEY_ID?: string;
  /** R2 S3 API secret access key used for presigning (secret). */
  S3_SECRET_ACCESS_KEY?: string;
  /** R2 S3 API endpoint, `https://<account>.r2.cloudflarestorage.com`. */
  S3_ENDPOINT?: string;
  /** Signs panel session cookies (HMAC-SHA256); a long random string (secret). */
  SESSION_SECRET?: string;

  // Optional settings: unset means the default from src/core/config.ts.

  /** Name of the R2 bucket bound as `R2_BUCKET`, used in presigned S3 URLs. */
  R2_BUCKET_NAME?: string;

  /** Maximum accepted archive size in bytes, as a decimal string. */
  MAX_UPLOAD_BYTES?: string;
  /** Anything but `"true"` disables comparing the running version with the latest GitHub release. */
  CHECK_UPDATES?: string;
  /** Anything but `"true"` hides the version in the footer of pages without a signed-in user. */
  SHOW_VERSION?: string;
  /** Comma-separated enabled ecosystems, e.g. `composer,npm,cargo,generic,nuget,swift,maven`. */
  ECOSYSTEMS?: string;
  /** How long after publishing files may still be appended to a generic version, in hours. */
  APPEND_WINDOW_HOURS?: string;
  /** Fixed prefix of issued tokens; unset or empty for none. */
  TOKEN_PREFIX?: string;
  /** Validity of an extended pull login token, in hours (default 24). */
  LOGIN_TOKEN_EXTENDED_TTL_HOURS?: string;
  /** Most package versions one publish login token can name (default 20, 1 to 100). */
  MAX_PUBLISH_SCOPES?: string;
  /** Days a dev build is kept after it was published (default 7, 0 to 3650; `0` keeps them all). */
  DEV_RETENTION_DAYS?: string;
  /** External credential providers (reserved, not implemented yet). */
  AUTH_PROVIDERS?: string;
}
