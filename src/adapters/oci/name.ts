/**
 * OCI repository names and the `<prefix>/**` grant pattern (docs/api.md 5.1 and 6.4).
 */

/** Longest repository name; the limit of a grant's package pattern too. */
export const MAX_REPOSITORY_NAME_LENGTH = 214;

const SEGMENT = "[a-z0-9]+(?:(?:\\.|_|-+)[a-z0-9]+)*";
const REPOSITORY_NAME_RE = new RegExp(`^${SEGMENT}(?:/${SEGMENT})*$`);
const SUBTREE_SUFFIX = "/**";

/**
 * Whether a name is a valid repository name: lower-case segments of the OCI distribution
 * grammar, any number of them. Stricter than that grammar in one point: a segment never
 * contains `__`, because R2 keys encode `/` as `__`.
 */
export function isRepositoryName(name: string): boolean {
  return name.length <= MAX_REPOSITORY_NAME_LENGTH && REPOSITORY_NAME_RE.test(name);
}

/**
 * The matcher of the pattern `<prefix>/**`: every repository below the literal prefix at any
 * depth, not the prefix itself. `null` for any other pattern.
 */
export function compileSubtreePattern(pattern: string): ((name: string) => boolean) | null {
  if (!pattern.endsWith(SUBTREE_SUFFIX)) return null;
  const parent = pattern.slice(0, -SUBTREE_SUFFIX.length);
  return isRepositoryName(parent) ? (name) => name.startsWith(`${parent}/`) : null;
}
