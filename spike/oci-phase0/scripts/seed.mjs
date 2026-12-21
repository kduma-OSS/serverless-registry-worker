#!/usr/bin/env node
/* global console, process -- Node globals; the repo eslint config targets the Worker */
// Copies an OCI image layout directory into the spike registry.
//
//   node scripts/seed.mjs <oci-layout-dir> <repo> [--tag T | --tag T=REF]... [--all]
//                         [--no-referrers] [--concurrency N] [--dry-run]
//
// Blobs go to R2 through presigned PUT URLs (never through the Worker); manifests, tags and
// referrer descriptors are small and go through POST /x/put.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  HarnessError,
  api,
  checksumToHex,
  config,
  formatBytes,
  main,
  pool,
  preflight,
  redactUrl,
  request,
  scrub,
  sha256File,
  sha256Hex,
  writeResult,
} from "./lib.mjs";

const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const REF_NAME = "org.opencontainers.image.ref.name";
const CONTAINERD_NAME = "io.containerd.image.name";
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const REPO_RE =
  /^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*)*$/;
const COSIGN_TAG_RE = /^sha256-([a-f0-9]{64})\.(sig|att|sbom)$/;
/** Blobs larger than this are never parsed while looking for referrers. */
const MAX_MANIFEST_BYTES = 4 << 20;

const USAGE = `usage: node scripts/seed.mjs <oci-layout-dir> <repo> [options]

  --tag T          tag the entry of index.json whose ref name is T as T; when the layout has
                   a single entry, tag that entry as T
  --tag T=REF      tag the entry named REF (ref name, its tag part, or sha256:<hex>) as T
  --all            seed every entry of index.json; named entries keep their tag
  --no-referrers   do not look for manifests whose "subject" points into the seeded graph,
                   nor for cosign legacy tags (sha256-<hex>.sig|.att|.sbom)
  --concurrency N  parallel uploads (default 4)
  --dry-run        walk and report, upload nothing

Without --tag and --all the layout must have exactly one entry; it is tagged with its ref
name, or "latest" when it has none.`;

function parseArgs(argv) {
  const args = {
    positional: [],
    tags: [],
    all: false,
    referrers: true,
    concurrency: 4,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tag") {
      const value = argv[++i];
      if (!value) throw new HarnessError("--tag needs a value");
      const eq = value.indexOf("=");
      args.tags.push(
        eq === -1 ? { tag: value } : { tag: value.slice(0, eq), ref: value.slice(eq + 1) },
      );
    } else if (a === "--all") args.all = true;
    else if (a === "--no-referrers") args.referrers = false;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--concurrency")
      args.concurrency = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
    else if (a === "-h" || a === "--help") args.help = true;
    else if (a.startsWith("--")) throw new HarnessError(`unknown option ${a}\n\n${USAGE}`);
    else args.positional.push(a);
  }
  return args;
}

/** The tag part of a ref name annotation: `latest`, `repo:latest`, `host:5000/repo:latest`. */
function tagOfRefName(name) {
  if (typeof name !== "string" || name === "" || name.includes("@")) return null;
  const last = name.slice(name.lastIndexOf("/") + 1);
  let tag = null;
  if (last.includes(":")) tag = last.slice(last.lastIndexOf(":") + 1);
  else if (!name.includes("/")) tag = last;
  return tag !== null && TAG_RE.test(tag) ? tag : null;
}

function hexOf(digest) {
  const m = /^sha256:([a-f0-9]{64})$/.exec(digest ?? "");
  if (!m) throw new HarnessError(`unsupported digest "${digest}" (sha256 only)`);
  return m[1];
}

class Layout {
  constructor(dir) {
    this.dir = resolve(dir);
    if (!existsSync(join(this.dir, "index.json"))) {
      throw new HarnessError(`${this.dir} is not an OCI image layout (no index.json)`);
    }
    if (!existsSync(join(this.dir, "oci-layout"))) {
      console.warn(`warning: ${this.dir} has no "oci-layout" file; continuing`);
    }
    let index;
    try {
      index = JSON.parse(readFileSync(join(this.dir, "index.json"), "utf8"));
    } catch (error) {
      throw new HarnessError(`cannot parse index.json: ${error.message}`);
    }
    this.entries = (index.manifests ?? []).map((descriptor) => {
      const refName =
        descriptor.annotations?.[REF_NAME] ?? descriptor.annotations?.[CONTAINERD_NAME] ?? null;
      const tag = tagOfRefName(descriptor.annotations?.[REF_NAME]) ?? tagOfRefName(refName);
      return { descriptor, refName, tag };
    });
  }

  path(digest) {
    return join(this.dir, "blobs", "sha256", hexOf(digest));
  }

  has(digest) {
    return existsSync(this.path(digest));
  }

  /** Every manifest-like blob of the layout that carries a `subject`. */
  subjectCarriers() {
    if (this.carriers) return this.carriers;
    this.carriers = [];
    const dir = join(this.dir, "blobs", "sha256");
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      const size = statSync(join(dir, name)).size;
      if (size > MAX_MANIFEST_BYTES) continue;
      const bytes = readFileSync(join(dir, name));
      if (bytes[0] !== 0x7b) continue; // "{"
      let json;
      try {
        json = JSON.parse(bytes.toString("utf8"));
      } catch {
        continue;
      }
      if (json?.schemaVersion === 2 && typeof json.subject?.digest === "string") {
        this.carriers.push({
          subject: json.subject.digest,
          descriptor: { mediaType: json.mediaType, digest: `sha256:${name}`, size },
        });
      }
    }
    return this.carriers;
  }
}

function describeEntries(layout) {
  return layout.entries
    .map(
      (e) =>
        `  ${e.descriptor.digest}  ${e.descriptor.mediaType ?? "?"}  ${e.refName ?? "(no ref name)"}`,
    )
    .join("\n");
}

/** Picks the root manifests: Map digest -> { descriptor, tags:Set }. */
function selectRoots(layout, args) {
  const roots = new Map();
  const add = (descriptor, tag) => {
    const root = roots.get(descriptor.digest) ?? { descriptor, tags: new Set() };
    if (tag) root.tags.add(tag);
    roots.set(descriptor.digest, root);
  };
  if (layout.entries.length === 0) throw new HarnessError("index.json lists no manifests");
  if (args.all) for (const e of layout.entries) add(e.descriptor, e.tag);
  for (const spec of args.tags) {
    if (!TAG_RE.test(spec.tag)) throw new HarnessError(`"${spec.tag}" is not a valid tag`);
    const ref = spec.ref ?? spec.tag;
    let found = layout.entries.filter(
      (e) => e.refName === ref || e.tag === ref || e.descriptor.digest === ref,
    );
    if (found.length === 0 && /^sha256:[a-f0-9]{64}$/.test(ref) && layout.has(ref)) {
      found = [{ descriptor: { digest: ref, size: statSync(layout.path(ref)).size } }];
    }
    if (found.length === 0 && spec.ref === undefined && layout.entries.length === 1)
      found = layout.entries;
    const digests = new Set(found.map((e) => e.descriptor.digest));
    if (digests.size !== 1) {
      throw new HarnessError(
        `--tag ${spec.tag}${spec.ref ? "=" + spec.ref : ""}: ${digests.size === 0 ? "no" : "more than one"} matching entry in index.json:\n${describeEntries(layout)}`,
      );
    }
    add(found[0].descriptor, spec.tag);
  }
  if (!args.all && args.tags.length === 0) {
    if (layout.entries.length !== 1) {
      throw new HarnessError(
        `index.json has ${layout.entries.length} entries; pick with --tag or --all:\n${describeEntries(layout)}`,
      );
    }
    add(layout.entries[0].descriptor, layout.entries[0].tag ?? "latest");
  }
  return roots;
}

/** Walks the graph. Fills `graph.manifests`, `graph.blobs`, `graph.referrers`, `graph.warnings`. */
function walk(layout, graph, descriptor, depth) {
  const digest = descriptor.digest;
  const known = graph.manifests.get(digest);
  if (known) {
    known.depth = Math.max(known.depth, depth);
    return known;
  }
  if (!layout.has(digest))
    throw new HarnessError(`manifest ${digest} is missing from ${layout.dir}/blobs`);
  const body = readFileSync(layout.path(digest));
  if (sha256Hex(body) !== hexOf(digest))
    throw new HarnessError(`blob ${digest} does not match its digest`);
  if (descriptor.size !== undefined && descriptor.size !== body.length) {
    throw new HarnessError(
      `manifest ${digest}: descriptor says ${descriptor.size} bytes, file has ${body.length}`,
    );
  }
  let json;
  try {
    json = JSON.parse(body.toString("utf8"));
  } catch (error) {
    throw new HarnessError(`manifest ${digest} is not JSON: ${error.message}`);
  }
  const isIndex = Array.isArray(json.manifests);
  const mediaType = descriptor.mediaType ?? json.mediaType ?? (isIndex ? OCI_INDEX : OCI_MANIFEST);
  if (descriptor.mediaType && json.mediaType && descriptor.mediaType !== json.mediaType) {
    graph.warnings.push(
      `${digest}: descriptor media type ${descriptor.mediaType} != body ${json.mediaType}`,
    );
  }
  const node = {
    digest,
    mediaType,
    size: body.length,
    body,
    json,
    kind: isIndex ? "index" : "manifest",
    depth,
  };
  graph.manifests.set(digest, node);
  if (isIndex) {
    for (const child of json.manifests) walk(layout, graph, child, depth + 1);
  } else {
    const files = [];
    if (json.config) files.push(["config", json.config]);
    for (const layer of json.layers ?? json.blobs ?? []) files.push(["layer", layer]);
    for (const [role, d] of files) {
      if (graph.blobs.has(d.digest) || graph.manifests.has(d.digest)) continue;
      if (!layout.has(d.digest)) {
        if (Array.isArray(d.urls) && d.urls.length > 0) {
          graph.warnings.push(`${d.digest}: foreign layer (urls) not in the layout, skipped`);
          continue;
        }
        throw new HarnessError(
          `${role} ${d.digest} of ${digest} is missing from ${layout.dir}/blobs`,
        );
      }
      const size = statSync(layout.path(d.digest)).size;
      if (d.size !== undefined && d.size !== size) {
        throw new HarnessError(
          `${role} ${d.digest}: descriptor says ${d.size} bytes, file has ${size}`,
        );
      }
      graph.blobs.set(d.digest, { digest: d.digest, size, role, mediaType: d.mediaType });
    }
  }
  if (typeof json.subject?.digest === "string") {
    const referrer = { mediaType, digest, size: body.length };
    const artifactType = json.artifactType ?? (isIndex ? undefined : json.config?.mediaType);
    if (artifactType) referrer.artifactType = artifactType;
    if (json.annotations && Object.keys(json.annotations).length > 0)
      referrer.annotations = json.annotations;
    graph.referrers.push({ subject: json.subject.digest, descriptor: referrer });
  }
  return node;
}

/** Adds referrers (OCI 1.1 `subject`) and cosign legacy tags that point into the graph. */
function discoverAttached(layout, graph, roots) {
  for (let changed = true; changed;) {
    changed = false;
    for (const carrier of layout.subjectCarriers()) {
      if (graph.manifests.has(carrier.subject) && !graph.manifests.has(carrier.descriptor.digest)) {
        walk(layout, graph, carrier.descriptor, 0);
        graph.discovered.push({
          kind: "referrer",
          digest: carrier.descriptor.digest,
          subject: carrier.subject,
        });
        changed = true;
      }
    }
    for (const entry of layout.entries) {
      const m = COSIGN_TAG_RE.exec(entry.tag ?? "");
      if (!m || !graph.manifests.has(`sha256:${m[1]}`)) continue;
      const root = roots.get(entry.descriptor.digest);
      if (root?.tags.has(entry.tag)) continue;
      walk(layout, graph, entry.descriptor, 0);
      roots.set(entry.descriptor.digest, {
        descriptor: entry.descriptor,
        tags: new Set([...(root?.tags ?? []), entry.tag]),
      });
      graph.discovered.push({
        kind: "cosign-legacy-tag",
        digest: entry.descriptor.digest,
        tag: entry.tag,
      });
      changed = true;
    }
  }
}

async function uploadBlob(layout, repo, blob, dryRun) {
  const hex = hexOf(blob.digest);
  const key = `blobs/${repo}/sha256/${hex}`;
  const head = dryRun ? { exists: false } : await api("/x/head", { key });
  if (head.exists && head.size === blob.size) {
    const stored = checksumToHex(head.checksums?.sha256);
    return {
      ...blob,
      key,
      action: "skipped",
      storedSha256: stored ?? null,
      storedSha256Matches: stored === hex,
    };
  }
  const actual = await sha256File(layout.path(blob.digest));
  if (actual !== hex)
    throw new HarnessError(`blob ${blob.digest} does not match its digest (file is ${actual})`);
  if (dryRun) return { ...blob, key, action: "would-upload" };
  const signed = await api("/x/presign-put", { key, size: blob.size, sha256: hex });
  // Exactly the returned headers; Content-Length is fixed, so the body is not chunked.
  const res = await request(signed.url, {
    method: "PUT",
    headers: signed.headers,
    bodyFile: layout.path(blob.digest),
    timeoutMs: 30 * 60_000,
  });
  if (res.status < 200 || res.status > 299) {
    throw new HarnessError(
      `PUT ${redactUrl(signed.url)} -> ${res.status}: ${scrub(res.text).slice(0, 400)}`,
    );
  }
  return { ...blob, key, action: "uploaded", status: res.status, ms: res.ms };
}

async function uploadManifest(repo, node, dryRun) {
  const hex = hexOf(node.digest);
  const key = `blobs/${repo}/sha256/${hex}`;
  const info = {
    digest: node.digest,
    mediaType: node.mediaType,
    size: node.size,
    kind: node.kind,
    key,
  };
  if (dryRun) return { ...info, action: "would-upload" };
  const head = await api("/x/head", { key });
  if (head.exists && head.size === node.size && head.httpMetadata?.contentType === node.mediaType) {
    return { ...info, action: "skipped" };
  }
  // A presigned PUT cannot set the content type, and the registry serves it as the media type.
  await api("/x/put", {
    key,
    base64: node.body.toString("base64"),
    contentType: node.mediaType,
    sha256: hex,
  });
  return { ...info, action: "uploaded" };
}

main(async () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.positional.length !== 2) {
    console.log(USAGE);
    return args.help ? 0 : 2;
  }
  const [layoutDir, repo] = args.positional;
  if (!REPO_RE.test(repo)) throw new HarnessError(`"${repo}" is not a valid repository name`);
  const layout = new Layout(layoutDir);
  const roots = selectRoots(layout, args);
  const graph = {
    manifests: new Map(),
    blobs: new Map(),
    referrers: [],
    warnings: [],
    discovered: [],
  };
  for (const root of roots.values()) walk(layout, graph, root.descriptor, 0);
  if (args.referrers) discoverAttached(layout, graph, roots);
  for (const r of graph.referrers) {
    if (!graph.manifests.has(r.subject)) {
      graph.warnings.push(
        `${r.descriptor.digest}: subject ${r.subject} is not part of what is seeded`,
      );
    }
  }

  const startedAt = new Date().toISOString();
  if (!args.dryRun) await preflight();
  const c = args.dryRun ? null : config();
  console.log(
    `seeding ${layout.dir} -> ${c ? c.host : "(dry run)"}/${repo}: ` +
      `${graph.manifests.size} manifests, ${graph.blobs.size} blobs`,
  );

  const blobs = await pool([...graph.blobs.values()], args.concurrency, async (blob) => {
    const out = await uploadBlob(layout, repo, blob, args.dryRun);
    console.log(
      `  ${out.action.padEnd(12)} ${blob.role.padEnd(6)} ${blob.digest.slice(0, 19)}  ${formatBytes(blob.size)}`,
    );
    return out;
  });
  // Children before parents, so a manifest never exists before what it references.
  const ordered = [...graph.manifests.values()].sort((a, b) => b.depth - a.depth);
  const manifests = [];
  for (const node of ordered) {
    const out = await uploadManifest(repo, node, args.dryRun);
    console.log(
      `  ${out.action.padEnd(12)} ${node.kind.padEnd(6)} ${node.digest.slice(0, 19)}  ${node.mediaType}`,
    );
    manifests.push(out);
  }

  const referrers = [];
  for (const r of graph.referrers) {
    const key = `referrers/${repo}/${hexOf(r.subject)}/${hexOf(r.descriptor.digest)}`;
    if (!args.dryRun) {
      await api("/x/put", {
        key,
        text: JSON.stringify(r.descriptor),
        contentType: "application/json",
      });
    }
    console.log(
      `  referrer     ${r.descriptor.digest.slice(0, 19)} -> ${r.subject.slice(0, 19)}  ${r.descriptor.artifactType ?? "(no artifactType)"}`,
    );
    referrers.push({ key, subject: r.subject, descriptor: r.descriptor });
  }
  const tags = [];
  for (const root of roots.values()) {
    const node = graph.manifests.get(root.descriptor.digest);
    for (const tag of root.tags) {
      const key = `tags/${repo}/${tag}`;
      const value = { digest: node.digest, mediaType: node.mediaType };
      if (!args.dryRun)
        await api("/x/put", { key, text: JSON.stringify(value), contentType: "application/json" });
      console.log(`  tag          ${tag} -> ${node.digest.slice(0, 19)}`);
      tags.push({ key, tag, ...value });
    }
  }

  const all = [...blobs, ...manifests];
  const sum = (items) => items.reduce((n, i) => n + i.size, 0);
  const uploaded = all.filter((i) => i.action === "uploaded" || i.action === "would-upload");
  const skipped = all.filter((i) => i.action === "skipped");
  const manifestBytes = sum(manifests);
  const result = {
    repo,
    registry: c ? c.host : null,
    layout: layout.dir,
    dryRun: args.dryRun,
    startedAt,
    finishedAt: new Date().toISOString(),
    totals: {
      uploaded: uploaded.length,
      uploadedBytes: sum(uploaded),
      skipped: skipped.length,
      skippedBytes: sum(skipped),
      tags: tags.length,
      referrers: referrers.length,
    },
    // Input for the plan's graph limits ("real multi-arch images fit the declared limits").
    graph: {
      roots: [...roots.values()].map((r) => ({ digest: r.descriptor.digest, tags: [...r.tags] })),
      manifests: manifests.length,
      indexes: manifests.filter((m) => m.kind === "index").length,
      blobs: blobs.length,
      files: all.length,
      maxDepth: Math.max(0, ...ordered.map((n) => n.depth)),
      totalBytes: sum(all),
      manifestBytes,
      largestManifestBytes: Math.max(0, ...manifests.map((m) => m.size)),
      // Size of the manifests inside a publish `init` request, where bodies travel as base64.
      manifestBytesBase64: manifests.reduce((n, m) => n + Math.ceil(m.size / 3) * 4, 0),
    },
    discovered: graph.discovered,
    warnings: graph.warnings,
    tags,
    referrers,
    manifests,
    blobs,
  };
  const path = args.dryRun ? null : writeResult(`seed-${repo.replaceAll("/", "_")}`, result);

  for (const w of graph.warnings) console.warn(`warning: ${w}`);
  const stale = blobs.filter((b) => b.action === "skipped" && !b.storedSha256Matches);
  if (stale.length) {
    console.warn(
      `warning: ${stale.length} skipped blob(s) have no matching SHA-256 stored in R2 (see the result file)`,
    );
  }
  const t = result.totals;
  console.log(
    `\n${args.dryRun ? "dry run" : "done"}: ${t.uploaded} uploaded (${formatBytes(t.uploadedBytes)}), ` +
      `${t.skipped} skipped (${formatBytes(t.skippedBytes)}), ${t.tags} tag(s), ${t.referrers} referrer(s)`,
  );
  console.log(
    `graph: ${result.graph.manifests} manifests (${result.graph.indexes} index), ${result.graph.blobs} blobs, ` +
      `depth ${result.graph.maxDepth}, manifests ${formatBytes(manifestBytes)}, total ${formatBytes(result.graph.totalBytes)}`,
  );
  if (tags.length && c)
    console.log(`pull: ${tags.map((x) => `${c.host}/${repo}:${x.tag}`).join("  ")}`);
  if (path) console.log(`result: ${path}`);
  return 0;
});
