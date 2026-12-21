#!/usr/bin/env node
/* global Buffer, URL, console, performance, process -- Node globals; the repo eslint config targets the Worker */
// Publishes one generated multi-platform image of hundreds of files through POST /x/bulk-init
// and POST /x/bulk-commit (each ONE Worker invocation) and measures it.
//
//   node scripts/bulk.mjs --platforms P --layers L [--repo R] [--tag T] [--concurrency N]
//                         [--expect-fail] [--no-upload] [--no-clean] [--local] [--offline]
//                         [--dump DIR] [--write-request FILE]
//   node scripts/bulk.mjs --summarize-tail <wrangler-tail.jsonl>
//   node scripts/bulk.mjs --table <results/bulk-*.json>...
//
// The image is generated in memory, deterministically: an OCI index with P platform manifests,
// each with 1 config and L layers (P * (L + 1) files, P + 1 manifests). Every layer is a real
// gzip'd tar with one small file, so real clients can pull the result.
//
// Flow: clean the repository -> bulk-init -> bulk-commit before any upload (must refuse) ->
// upload every file to its presigned URL -> bulk-commit -> verify through /v2/.
// Result: results/bulk-PxL.json (no signed URLs, no credentials).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import {
  HarnessError,
  api,
  apiRaw,
  config,
  formatBytes,
  main,
  pool,
  preflight,
  redactUrl,
  request,
  scrub,
  sha256Hex,
  writeResult,
} from "./lib.mjs";

const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const OCI_CONFIG = "application/vnd.oci.image.config.v1+json";
const OCI_LAYER = "application/vnd.oci.image.layer.v1.tar+gzip";
const ACCEPT = [OCI_INDEX, OCI_MANIFEST].join(", ");
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
/** Fixed timestamp of everything generated (2023-11-14T22:13:20Z). */
const EPOCH = 1_700_000_000;

const BASE_PLATFORMS = [
  { os: "linux", architecture: "arm64" },
  { os: "linux", architecture: "amd64" },
  { os: "linux", architecture: "arm", variant: "v7" },
  { os: "linux", architecture: "arm", variant: "v6" },
  { os: "linux", architecture: "386" },
  { os: "linux", architecture: "ppc64le" },
  { os: "linux", architecture: "s390x" },
  { os: "linux", architecture: "riscv64" },
];

const USAGE = `usage: bulk.mjs --platforms P --layers L [options]
  --repo R            repository (default: spike/bulk-PxL)
  --tag T             tag written by the commit (default: 1.0.0)
  --concurrency N     parallel uploads and blob HEADs (default: 8)
  --expect-fail       a failing init/commit is the recorded observation; exit code stays 0
  --no-upload         stop after bulk-init (nothing is written to the bucket)
  --no-clean          keep what the repository already holds (skips the commit-before-upload check)
  --local             for wrangler dev: upload through POST /x/put instead of the presigned
                      URLs, and do not follow the blob redirect
  --offline           generate only, no network
  --dump DIR          also write the image as an OCI image layout to DIR
  --write-request F   also write the bulk-init/bulk-commit request body to F
other modes:
  --summarize-tail F  cpuTime/wallTime of the bulk requests in a 'wrangler tail --format json' file
  --table F...        one line per results/bulk-*.json`;

function parseArgs(argv) {
  const opts = {
    platforms: 0,
    layers: 0,
    repo: "",
    tag: "1.0.0",
    concurrency: 8,
    expectFail: false,
    upload: true,
    clean: true,
    local: false,
    offline: false,
    dump: "",
    writeRequest: "",
    summarizeTail: "",
    table: null,
  };
  const value = (i, name) => {
    if (argv[i] === undefined) throw new HarnessError(`${name} needs a value\n${USAGE}`);
    return argv[i];
  };
  const int = (i, name) => {
    const n = Number(value(i, name));
    if (!Number.isInteger(n) || n < 1) throw new HarnessError(`${name} must be a positive integer`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--platforms") opts.platforms = int(++i, a);
    else if (a === "--layers") opts.layers = int(++i, a);
    else if (a === "--repo") opts.repo = value(++i, a);
    else if (a === "--tag") opts.tag = value(++i, a);
    else if (a === "--concurrency") opts.concurrency = int(++i, a);
    else if (a === "--expect-fail") opts.expectFail = true;
    else if (a === "--no-upload") opts.upload = false;
    else if (a === "--no-clean") opts.clean = false;
    else if (a === "--local") opts.local = true;
    else if (a === "--offline") opts.offline = true;
    else if (a === "--dump") opts.dump = value(++i, a);
    else if (a === "--write-request") opts.writeRequest = value(++i, a);
    else if (a === "--summarize-tail") opts.summarizeTail = value(++i, a);
    else if (a === "--table") {
      opts.table = argv.slice(i + 1);
      break;
    } else if (a === "-h" || a === "--help") {
      console.log(USAGE);
      process.exit(0);
    } else throw new HarnessError(`unknown option ${a}\n${USAGE}`);
  }
  return opts;
}

// --- image generation ------------------------------------------------------------------------

/** A ustar archive with one regular file (mode 0644, root:root, fixed mtime) and the end marker. */
function tarOneFile(name, content) {
  const header = Buffer.alloc(512);
  const field = (text, offset, length) => {
    if (Buffer.byteLength(text) > length) throw new Error(`tar field too long: ${text}`);
    header.write(text, offset, "latin1");
  };
  const octal = (n, digits) => n.toString(8).padStart(digits, "0") + "\0";
  field(name, 0, 100);
  field(octal(0o644, 7), 100, 8);
  field(octal(0, 7), 108, 8); // uid
  field(octal(0, 7), 116, 8); // gid
  field(octal(content.length, 11), 124, 12);
  field(octal(EPOCH, 11), 136, 12);
  header.fill(" ", 148, 156); // the checksum is computed with its own field as spaces
  field("0", 156, 1); // regular file
  field("ustar\0", 257, 6);
  field("00", 263, 2);
  field("root", 265, 32);
  field("root", 297, 32);
  field(octal(0, 7), 329, 8); // devmajor
  field(octal(0, 7), 337, 8); // devminor
  let sum = 0;
  for (const byte of header) sum += byte;
  field(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding, Buffer.alloc(1024)]);
}

/**
 * gzip with a hand-written header (no mtime, no name, OS "unknown"), so the bytes do not depend
 * on the clock or the platform the way `gzipSync` output does.
 */
function gzipFixed(data) {
  const header = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]);
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(data) >>> 0, 0);
  trailer.writeUInt32LE(data.length >>> 0, 4);
  return Buffer.concat([header, deflateRawSync(data, { level: 9 }), trailer]);
}

/** The platform of manifest `i`: the eight base platforms, then again with an `os.version`. */
function platformOf(i) {
  const platform = { ...BASE_PLATFORMS[i % BASE_PLATFORMS.length] };
  const round = Math.floor(i / BASE_PLATFORMS.length);
  if (round > 0) platform["os.version"] = `bulk.${round}`;
  return platform;
}

const platformName = (p) =>
  [p.os, p.architecture, p.variant].filter(Boolean).join("/") +
  (p["os.version"] ? `@${p["os.version"]}` : "");

/**
 * Generates the image. Returns `{ root, blobs, manifests, files }`: `blobs` maps every digest
 * to its bytes; `manifests` and `files` are in the order of the request (root manifest last).
 */
export function generateImage(platforms, layers) {
  const blobs = new Map();
  const files = [];
  const manifests = [];
  const add = (bytes) => {
    const digest = `sha256:${sha256Hex(bytes)}`;
    blobs.set(digest, bytes);
    return digest;
  };
  const addFile = (bytes, mediaType) => {
    const digest = add(bytes);
    files.push({ digest, size: bytes.length });
    return { mediaType, digest, size: bytes.length };
  };
  const addManifest = (doc, mediaType) => {
    const bytes = Buffer.from(JSON.stringify(doc));
    const digest = add(bytes);
    manifests.push({ digest, mediaType, bytes });
    return { mediaType, digest, size: bytes.length };
  };
  const created = new Date(EPOCH * 1000).toISOString();
  const width = String(Math.max(platforms, layers)).length;
  const pad = (n) => String(n).padStart(width, "0");

  const children = [];
  for (let p = 0; p < platforms; p++) {
    const platform = platformOf(p);
    const layerDescriptors = [];
    const diffIds = [];
    const history = [];
    for (let l = 0; l < layers; l++) {
      // Unique per (image shape, platform, layer): no two blobs of a run are the same object.
      const text = `sreg bulk fixture ${platforms}x${layers}: platform ${p} (${platformName(platform)}), layer ${l}\n`;
      const tar = tarOneFile(`bulk-p${pad(p)}-l${pad(l)}.txt`, Buffer.from(text));
      diffIds.push(`sha256:${sha256Hex(tar)}`);
      layerDescriptors.push(addFile(gzipFixed(tar), OCI_LAYER));
      history.push({ created, created_by: `bulk.mjs platform ${p} layer ${l}` });
    }
    const imageConfig = {
      created,
      ...platform,
      config: {},
      rootfs: { type: "layers", diff_ids: diffIds },
      history,
    };
    const configDescriptor = addFile(Buffer.from(JSON.stringify(imageConfig)), OCI_CONFIG);
    const manifest = {
      schemaVersion: 2,
      mediaType: OCI_MANIFEST,
      config: configDescriptor,
      layers: layerDescriptors,
    };
    children.push({ ...addManifest(manifest, OCI_MANIFEST), platform });
  }
  const index = { schemaVersion: 2, mediaType: OCI_INDEX, manifests: children };
  const root = addManifest(index, OCI_INDEX).digest;
  return { root, blobs, manifests, files };
}

/** Writes the image as an OCI image layout (for `tar -tzf`, skopeo, crane, ...). */
function dumpLayout(dir, image, tag) {
  mkdirSync(join(dir, "blobs", "sha256"), { recursive: true });
  for (const [digest, bytes] of image.blobs) {
    writeFileSync(join(dir, "blobs", "sha256", digest.slice("sha256:".length)), bytes);
  }
  writeFileSync(join(dir, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }));
  const root = image.manifests[image.manifests.length - 1];
  const layoutIndex = {
    schemaVersion: 2,
    mediaType: OCI_INDEX,
    manifests: [
      {
        mediaType: root.mediaType,
        digest: root.digest,
        size: root.bytes.length,
        annotations: { "org.opencontainers.image.ref.name": tag },
      },
    ],
  };
  writeFileSync(join(dir, "index.json"), JSON.stringify(layoutIndex));
}

// --- the run -----------------------------------------------------------------------------------

/** What is kept of a bulk answer: never the upload URLs. */
function summarizeAnswer(res, requestBytes) {
  const j = res.json ?? {};
  const out = {
    status: res.status,
    clientMs: res.ms,
    requestBytes,
    responseBytes: Buffer.byteLength(res.text),
  };
  for (const key of ["ok", "counts", "timing", "note", "error", "message", "stage"]) {
    if (j[key] !== undefined) out[key] = j[key];
  }
  for (const key of ["completedHeads", "completedManifestPuts", "completedTagPuts"]) {
    if (j[key] !== undefined) out[key] = j[key];
  }
  if (j.completedPresigns !== undefined) out.completedPresigns = j.completedPresigns;
  if (Array.isArray(j.uploads)) out.uploads = j.uploads.length;
  if (j.failures) {
    out.failures = {};
    for (const [name, list] of Object.entries(j.failures)) {
      out.failures[name] = { count: list.length, first: list.slice(0, 3) };
    }
  }
  if (res.json === undefined) out.body = scrub(res.text).slice(0, 500);
  return out;
}

async function uploadAll(image, uploads, opts) {
  const started = performance.now();
  const failed = [];
  await pool(uploads, opts.concurrency, async (upload) => {
    const bytes = image.blobs.get(upload.digest);
    try {
      let res;
      if (opts.local) {
        const hex = upload.digest.slice("sha256:".length);
        const key = `blobs/${opts.repo}/sha256/${hex}`;
        res = await apiRaw("/x/put", { key, base64: bytes.toString("base64"), sha256: hex });
      } else {
        res = await request(upload.url, { method: "PUT", headers: upload.headers, body: bytes });
      }
      if (res.status < 200 || res.status > 299) {
        failed.push({
          digest: upload.digest,
          status: res.status,
          body: scrub(res.text).slice(0, 300),
        });
      }
    } catch (error) {
      failed.push({ digest: upload.digest, status: 0, body: scrub(error.message) });
    }
  });
  return {
    via: opts.local ? "POST /x/put (local)" : "presigned PUT",
    target: opts.local || !uploads[0] ? undefined : redactUrl(uploads[0].url),
    files: uploads.length,
    concurrency: opts.concurrency,
    ms: Math.round(performance.now() - started),
    failed: failed.length,
    firstFailures: failed.slice(0, 5),
  };
}

async function verify(image, opts) {
  const c = config();
  const auth = { authorization: c.authorization };
  const out = {};

  const manifest = await request(`${c.url}/v2/${opts.repo}/manifests/${opts.tag}`, {
    headers: { ...auth, accept: ACCEPT },
    hashBody: true,
    maxBody: 8 << 20,
  });
  out.manifest = {
    status: manifest.status,
    dockerContentDigest: manifest.headers["docker-content-digest"] ?? null,
    contentType: manifest.headers["content-type"] ?? null,
    bodyDigest: `sha256:${manifest.sha256}`,
    ms: manifest.ms,
  };
  out.manifest.ok =
    manifest.status === 200 &&
    out.manifest.dockerContentDigest === image.root &&
    out.manifest.bodyDigest === image.root;

  const started = performance.now();
  const statuses = {};
  await pool(image.files, opts.concurrency, async (file) => {
    let status;
    try {
      const res = await request(`${c.url}/v2/${opts.repo}/blobs/${file.digest}`, {
        method: "HEAD",
        headers: auth,
      });
      status = Number(res.headers["content-length"]) === file.size ? res.status : "wrong-size";
    } catch {
      status = "network-error";
    }
    statuses[status] = (statuses[status] ?? 0) + 1;
  });
  out.blobHeads = {
    files: image.files.length,
    ok200: statuses[200] ?? 0,
    statuses,
    ms: Math.round(performance.now() - started),
  };
  out.blobHeads.ok = out.blobHeads.ok200 === image.files.length;

  // One blob, the way a client fetches it: 302 from the Worker, then the presigned URL
  // WITHOUT the Authorization header.
  const sample = image.files[0];
  const first = await request(`${c.url}/v2/${opts.repo}/blobs/${sample.digest}`, { headers: auth });
  out.blobGet = { digest: sample.digest, status: first.status };
  const location = first.headers.location;
  if (first.status === 302 && location && !opts.local) {
    const second = await request(location, { hashBody: true });
    out.blobGet.location = redactUrl(location);
    out.blobGet.redirectStatus = second.status;
    out.blobGet.bodyDigest = `sha256:${second.sha256}`;
    out.blobGet.ok = second.status === 200 && out.blobGet.bodyDigest === sample.digest;
  } else if (opts.local) {
    out.blobGet.note = "local run: the redirect target is not reachable, only the 302 is checked";
    out.blobGet.ok = first.status === 302 && Boolean(location);
  } else {
    out.blobGet.ok = false;
  }
  out.ok = out.manifest.ok && out.blobHeads.ok && out.blobGet.ok;
  return out;
}

async function run(opts) {
  if (!opts.platforms || !opts.layers) throw new HarnessError(USAGE);
  const shape = `${opts.platforms}x${opts.layers}`;
  opts.repo ||= `spike/bulk-${shape}`;

  const generateStarted = performance.now();
  const image = generateImage(opts.platforms, opts.layers);
  const generateMs = Math.round(performance.now() - generateStarted);
  const body = {
    repo: opts.repo,
    tag: opts.tag,
    root: image.root,
    manifests: image.manifests.map((m) => ({
      digest: m.digest,
      mediaType: m.mediaType,
      body: m.bytes.toString("base64"),
    })),
    files: image.files,
  };
  const requestBytes = Buffer.byteLength(JSON.stringify(body));
  const sum = (list, f) => list.reduce((n, item) => n + f(item), 0);
  const manifestSizes = image.manifests.map((m) => m.bytes.length);
  const report = {
    name: `bulk-${shape}`,
    startedAt: new Date().toISOString(),
    params: {
      platforms: opts.platforms,
      layers: opts.layers,
      repo: opts.repo,
      tag: opts.tag,
      concurrency: opts.concurrency,
      expectFail: opts.expectFail,
      local: opts.local,
    },
    image: {
      root: image.root,
      files: image.files.length,
      manifests: image.manifests.length,
      fileBytes: sum(image.files, (f) => f.size),
      manifestBytes: sum(manifestSizes, (n) => n),
      largestManifestBytes: Math.max(...manifestSizes),
      requestBytes,
      requestLimitBytes: MAX_REQUEST_BYTES,
      generateMs,
    },
    result: "not-run",
  };
  console.log(
    `image ${shape}: ${report.image.files} files (${formatBytes(report.image.fileBytes)}), ` +
      `${report.image.manifests} manifests (${formatBytes(report.image.manifestBytes)}), ` +
      `request ${formatBytes(requestBytes)} of ${formatBytes(MAX_REQUEST_BYTES)}`,
  );
  console.log(`root ${image.root}`);
  if (opts.dump) {
    dumpLayout(resolve(opts.dump), image, opts.tag);
    console.log(`layout written to ${resolve(opts.dump)}`);
  }
  if (opts.writeRequest) {
    writeFileSync(resolve(opts.writeRequest), JSON.stringify(body));
    console.log(`request written to ${resolve(opts.writeRequest)}`);
  }
  if (opts.offline) return 0;

  await preflight();
  const c = config();
  const finish = (result) => {
    report.result = result;
    const path = writeResult(report.name, report);
    const failed = result !== "ok" && result !== "init-only";
    console.log(
      `result: ${result}${failed && opts.expectFail ? " (recorded, --expect-fail)" : ""}`,
    );
    console.log(`written: ${path}`);
    return failed && !opts.expectFail ? 1 : 0;
  };

  if (opts.clean && opts.upload) {
    const blobs = await api("/x/delete", { prefix: `blobs/${opts.repo}/` });
    await api("/x/delete", { keys: [`tags/${opts.repo}/${opts.tag}`] });
    report.cleaned = { deletedBlobs: blobs.deleted };
  }

  // 1. init: one invocation validates the graph and presigns every upload.
  const initRes = await apiRaw("/x/bulk-init", body);
  report.init = summarizeAnswer(initRes, requestBytes);
  const uploads = initRes.json?.uploads;
  console.log(
    `bulk-init: HTTP ${initRes.status} in ${initRes.ms} ms, ` +
      `${Array.isArray(uploads) ? uploads.length : 0} upload URLs, ` +
      `answer ${formatBytes(report.init.responseBytes)}, worker timing ${JSON.stringify(report.init.timing ?? null)}`,
  );
  if (initRes.status !== 200 || !Array.isArray(uploads) || uploads.length !== image.files.length) {
    console.log(`  ${scrub(JSON.stringify(report.init)).slice(0, 600)}`);
    return finish("init-failed");
  }
  if (!opts.upload) return finish("init-only");

  // 2. negative check: a commit before any upload must refuse and write nothing.
  if (opts.clean) {
    const early = await apiRaw("/x/bulk-commit", body);
    const rootGet = await request(`${c.url}/v2/${opts.repo}/manifests/${image.root}`, {
      headers: { authorization: c.authorization, accept: ACCEPT },
    });
    const missing = early.json?.failures?.missing?.length ?? null;
    report.commitBeforeUpload = {
      ...summarizeAnswer(early, requestBytes),
      rootManifestStatus: rootGet.status,
      asExpected:
        early.json?.ok === false && missing === image.files.length && rootGet.status === 404,
    };
    console.log(
      `commit before upload: HTTP ${early.status}, ok=${early.json?.ok}, missing=${missing}, ` +
        `root manifest GET ${rootGet.status} -> ${report.commitBeforeUpload.asExpected ? "as expected" : "UNEXPECTED"}`,
    );
  } else {
    report.commitBeforeUpload = {
      skipped: "--no-clean: the repository may already hold the files",
    };
  }

  // 3. uploads: straight to R2, never through the Worker.
  report.upload = await uploadAll(image, uploads, opts);
  console.log(
    `upload: ${report.upload.files} files in ${report.upload.ms} ms ` +
      `(concurrency ${opts.concurrency}), ${report.upload.failed} failed`,
  );

  // 4. commit: one invocation heads every file and writes every manifest and the tag.
  const commitRes = await apiRaw("/x/bulk-commit", body);
  report.commit = summarizeAnswer(commitRes, requestBytes);
  console.log(
    `bulk-commit: HTTP ${commitRes.status} in ${commitRes.ms} ms, ok=${commitRes.json?.ok}, ` +
      `counts ${JSON.stringify(report.commit.counts ?? null)}, worker timing ${JSON.stringify(report.commit.timing ?? null)}`,
  );
  if (commitRes.status !== 200 || commitRes.json?.ok !== true) {
    console.log(`  ${scrub(JSON.stringify(report.commit)).slice(0, 600)}`);
    return finish("commit-failed");
  }

  // 5. what a client sees.
  report.verify = await verify(image, opts);
  const v = report.verify;
  console.log(
    `verify: manifest ${v.manifest.status} ${v.manifest.ok ? "digest ok" : "DIGEST MISMATCH"}, ` +
      `blob HEAD 200 for ${v.blobHeads.ok200}/${v.blobHeads.files} in ${v.blobHeads.ms} ms, ` +
      `blob GET ${v.blobGet.status}${v.blobGet.redirectStatus ? ` -> ${v.blobGet.redirectStatus}` : ""} ${v.blobGet.ok ? "ok" : "FAILED"}`,
  );
  const expectedNegative =
    report.commitBeforeUpload.skipped || report.commitBeforeUpload.asExpected;
  if (report.upload.failed > 0) return finish("upload-failed");
  if (!v.ok) return finish("verify-failed");
  if (!expectedNegative) return finish("commit-before-upload-unexpected");
  return finish("ok");
}

// --- other modes -------------------------------------------------------------------------------

/** Splits a stream of concatenated (possibly pretty-printed) JSON values. */
function* jsonValues(text) {
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") {
      if (depth++ === 0) start = i;
    } else if (ch === "}" && depth > 0 && --depth === 0) {
      try {
        yield JSON.parse(text.slice(start, i + 1));
      } catch {
        // Not an event (wrangler prints other lines too): skip.
      }
    }
  }
}

/** Prints cpuTime/wallTime of the bulk requests in the output of `wrangler tail --format json`. */
function summarizeTail(file) {
  const cell = (v, n) => String(v ?? "-").padEnd(n);
  let rows = 0;
  for (const event of jsonValues(readFileSync(file, "utf8"))) {
    let marker;
    for (const log of event.logs ?? []) {
      for (const message of Array.isArray(log.message) ? log.message : [log.message]) {
        try {
          const parsed = typeof message === "string" ? JSON.parse(message) : message;
          if (parsed && typeof parsed === "object" && "bulk" in parsed) marker = parsed;
        } catch {
          // Some other log line.
        }
      }
    }
    // An invocation that was killed (exceededCpu, ...) never logs: match it by its URL as well.
    let path = "";
    try {
      path = new URL(event.event?.request?.url).pathname;
    } catch {
      // Not a fetch event.
    }
    const kind = marker?.bulk ?? /^\/x\/bulk-(init|commit)$/.exec(path)?.[1];
    if (!kind) continue;
    if (rows++ === 0) {
      console.log("kind    files  manifests  reqBytes  status  outcome         cpuTime  wallTime");
    }
    console.log(
      [
        cell(kind, 6),
        cell(marker?.files, 5),
        cell(marker?.manifests, 9),
        cell(marker?.requestBytes, 8),
        cell(marker?.status ?? event.event?.response?.status, 6),
        cell(event.outcome, 14),
        cell(event.cpuTime, 7),
        cell(event.wallTime, 8),
      ].join("  "),
    );
  }
  if (rows === 0) console.log("no bulk requests in the tail (was it connected during the run?)");
  else console.log("(cpuTime and wallTime in ms, as reported by the Workers runtime)");
}

/** One line per result file: the compact table at the end of bulk.sh. */
function table(files) {
  const cell = (v, n) => String(v ?? "-").padStart(n);
  console.log(
    "run        files  manifests  reqBytes  init ms  commit ms  upload ms  heads200  result",
  );
  for (const file of files) {
    let r;
    try {
      r = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      console.log(
        `${basename(file, ".json")
          .replace(/^bulk-/, "")
          .padEnd(9)}  (no result file)`,
      );
      continue;
    }
    const detail =
      r.result === "init-failed"
        ? ` (init HTTP ${r.init?.status}: ${r.init?.error ?? r.init?.message ?? r.init?.body ?? ""})`
        : r.result === "commit-failed"
          ? ` (commit HTTP ${r.commit?.status}, stage ${r.commit?.stage ?? "-"}, heads ${r.commit?.completedHeads ?? r.commit?.counts?.heads ?? "-"}: ${r.commit?.error ?? r.commit?.body ?? ""})`
          : "";
    console.log(
      [
        `${r.params.platforms}x${r.params.layers}`.padEnd(9),
        cell(r.image.files, 5),
        cell(r.image.manifests, 9),
        cell(r.image.requestBytes, 8),
        cell(r.init?.clientMs, 7),
        cell(r.commit?.clientMs, 9),
        cell(r.upload?.ms, 9),
        cell(r.verify?.blobHeads?.ok200, 8),
        ` ${r.result}${scrub(detail).slice(0, 200)}`,
      ].join("  "),
    );
  }
  console.log("(init/commit ms: client wall clock of the one HTTP request)");
}

main(async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.summarizeTail) return summarizeTail(opts.summarizeTail);
  if (opts.table) return table(opts.table);
  return run(opts);
});
