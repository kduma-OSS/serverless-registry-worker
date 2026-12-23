#!/usr/bin/env node
/* global Buffer, URL, URLSearchParams, console, performance, process, setTimeout -- Node globals; the repo eslint config targets the Worker */
// Helper of run.sh for everything that is awkward in bash 3.2: JSON, OCI layouts, complete
// verified pulls and timed or parallel API calls. Node built-ins only. Tokens are read from
// files (--token-file), never from the command line, and are never printed.
import { createHash, createHmac } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { basename, join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const OCI_CONFIG = "application/vnd.oci.image.config.v1+json";
const OCI_LAYER = "application/vnd.oci.image.layer.v1.tar+gzip";
const COSIGN_PAYLOAD = "application/vnd.dev.cosign.simplesigning.v1+json";
const ACCEPT = [
  OCI_INDEX,
  OCI_MANIFEST,
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
/** Fixed timestamp of everything generated (2023-11-14T22:13:20Z). */
const EPOCH = 1_700_000_000;

class HelperError extends Error {}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const blobPath = (dir, digest) => join(dir, "blobs", "sha256", digest.slice("sha256:".length));

/** Presigned query strings and credentials never leave this process. */
function scrub(text) {
  return String(text)
    .replace(/(https?:\/\/[^\s"'<>?\\]+)\?[^\s"'<>\\]+/g, "$1?<redacted>")
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=:._-]{8,}/g, "$1 <redacted>");
}

/** `--name value` options (repeated ones become a list), `--flag` and positional arguments. */
function parseArgs(argv, flags = []) {
  const options = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      options._.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (flags.includes(name)) {
      options[name] = true;
      continue;
    }
    if (argv[i + 1] === undefined) throw new HelperError(`${arg} needs a value`);
    (options[name] ??= []).push(argv[++i]);
  }
  return options;
}
const one = (options, name, fallback) => {
  const value = options[name]?.at(-1) ?? fallback;
  if (value === undefined) throw new HelperError(`--${name} is required`);
  return value;
};
const int = (options, name, fallback) => {
  const value = Number(one(options, name, fallback));
  if (!Number.isInteger(value) || value < 0) throw new HelperError(`--${name} is not a number`);
  return value;
};

// --- HTTP --------------------------------------------------------------------------------------

/**
 * One request over `node:http(s)`, which sends a body with a fixed `Content-Length` as a
 * presigned PUT requires. Resolves for every status; the body is hashed and kept up to 32 MiB.
 */
function request(url, { method = "GET", headers = {}, body, timeoutMs = 300_000, agent } = {}) {
  const target = new URL(url);
  const mod = target.protocol === "http:" ? http : https;
  const all = { ...headers };
  if (body !== undefined) all["content-length"] = String(Buffer.byteLength(body));
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const failed = (error) =>
      reject(new HelperError(`${method} ${scrub(url)}: ${scrub(error.message || error.code)}`));
    const req = mod.request(target, { method, headers: all, agent }, (res) => {
      const hash = createHash("sha256");
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        hash.update(chunk);
        if (size < 32 << 20) chunks.push(chunk);
        size += chunk.length;
      });
      res.on("error", failed);
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
          size,
          sha256: hash.digest("hex"),
          ms: Math.round(performance.now() - started),
        }),
      );
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs} ms`)));
    req.on("error", failed);
    req.end(body);
  });
}

function registry(options) {
  const token = readFileSync(one(options, "token-file"), "utf8").trim();
  const base = one(options, "url").replace(/\/+$/, "");
  const secure = base.startsWith("https:");
  const agent = new (secure ? https : http).Agent({ keepAlive: true, maxSockets: 32 });
  const authorization = `Basic ${Buffer.from(token).toString("base64")}`;
  return {
    /** `/v2/…` */
    read: (path, extra = {}) =>
      request(base + path, { headers: { authorization, accept: ACCEPT }, agent, ...extra }),
    /** `/api/…` with a JSON body; adds the parsed answer as `json`. */
    api: async (method, path, json) => {
      const res = await request(base + path, {
        method,
        agent,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: json === undefined ? undefined : JSON.stringify(json),
      });
      try {
        res.json = JSON.parse(res.body.toString("utf8"));
      } catch {
        res.json = undefined;
      }
      return res;
    },
    close: () => agent.destroy(),
  };
}

const explain = (res) =>
  `${res.status} ${res.json?.error ?? ""} ${scrub(res.json?.message ?? res.body.toString("utf8").slice(0, 200))}`;

/**
 * Calls `call` again while it answers `429`, as `Retry-After` says; `limited` collects them. With
 * `failed`, an answer of 500 or above is collected there and the call repeated up to three times: a
 * run of hours meets a failure of the platform sooner or later, and the report has to tell it from
 * a limit of the registry.
 */
async function patiently(call, limited, attempts = 30, failed = null) {
  for (let attempt = 1, failures = 0; ; attempt++) {
    const res = await call();
    if (failed !== null && res.status >= 500 && failures < 3) {
      failed.push({ at: new Date().toISOString(), answer: explain(res).trim() });
      await sleep(2000 * ++failures);
      continue;
    }
    if (res.status !== 429 || attempt === attempts) return res;
    limited.push({
      retryAfter: res.headers["retry-after"] ?? null,
      error: res.json?.error ?? null,
      message: res.json?.message ?? null,
    });
    await sleep(Math.max(1, Number(res.headers["retry-after"]) || 1) * 1000 + Math.random() * 500);
  }
}

// --- synthetic images ----------------------------------------------------------------------------

/** A ustar archive with one regular file and the end marker. */
function tarOneFile(name, content) {
  const header = Buffer.alloc(512);
  const field = (text, offset) => header.write(text, offset, "latin1");
  const octal = (n, digits) => n.toString(8).padStart(digits, "0") + "\0";
  field(name, 0);
  field(octal(0o644, 7), 100);
  field(octal(0, 7), 108);
  field(octal(0, 7), 116);
  field(octal(content.length, 11), 124);
  field(octal(EPOCH, 11), 136);
  header.fill(" ", 148, 156);
  field("0", 156);
  field("ustar\0", 257);
  field("00", 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  field(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding, Buffer.alloc(1024)]);
}

/** gzip with a fixed header, so that the bytes do not depend on the clock or the platform. */
function gzipFixed(data) {
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(data) >>> 0, 0);
  trailer.writeUInt32LE(data.length % 2 ** 32, 4);
  const header = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]);
  return Buffer.concat([header, deflateRawSync(data, { level: 6 }), trailer]);
}

/** Incompressible bytes that depend only on `seed`. */
function noise(seed, length) {
  const parts = [];
  for (let i = 0, have = 0; have < length; i++, have += 32) {
    parts.push(createHash("sha256").update(`${seed}:${i}`).digest());
  }
  return Buffer.concat(parts).subarray(0, length);
}

const PLATFORMS = [
  { os: "linux", architecture: "amd64" },
  { os: "linux", architecture: "arm64" },
  { os: "linux", architecture: "arm", variant: "v7" },
  { os: "linux", architecture: "arm", variant: "v6" },
  { os: "linux", architecture: "386" },
  { os: "linux", architecture: "ppc64le" },
  { os: "linux", architecture: "s390x" },
  { os: "linux", architecture: "riscv64" },
];

/** Collects the blobs of one layout; every generated thing is a pure function of its input. */
class Image {
  blobs = new Map();

  add(bytes, mediaType) {
    const digest = `sha256:${sha256(bytes)}`;
    this.blobs.set(digest, bytes);
    return { mediaType, digest, size: bytes.length };
  }

  json(document) {
    return this.add(Buffer.from(JSON.stringify(document)), document.mediaType);
  }

  layer(seed, bytes) {
    const content = bytes > 0 ? noise(seed, bytes) : Buffer.from(`${seed}\n`);
    const tar = tarOneFile(`e2e-${sha256(seed).slice(0, 12)}.txt`, content);
    return {
      descriptor: this.add(gzipFixed(tar), OCI_LAYER),
      diffId: `sha256:${sha256(tar)}`,
      seed,
    };
  }

  manifest(layers, platform) {
    const created = new Date(EPOCH * 1000).toISOString();
    const config = {
      created,
      ...platform,
      config: {},
      rootfs: { type: "layers", diff_ids: layers.map((l) => l.diffId) },
      history: layers.map((l) => ({ created, created_by: `e2e ${l.seed}` })),
    };
    return this.json({
      schemaVersion: 2,
      mediaType: OCI_MANIFEST,
      config: this.add(Buffer.from(JSON.stringify(config)), OCI_CONFIG),
      layers: layers.map((l) => l.descriptor),
    });
  }

  write(dir, entries) {
    mkdirSync(join(dir, "blobs", "sha256"), { recursive: true });
    for (const [digest, bytes] of this.blobs) writeFileSync(blobPath(dir, digest), bytes);
    writeFileSync(join(dir, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }));
    const index = { schemaVersion: 2, mediaType: OCI_INDEX, manifests: entries };
    writeFileSync(join(dir, "index.json"), JSON.stringify(index));
  }
}

/**
 * image --out DIR [--layer SEED]... [--layers N --seed S] [--platforms P] [--layer-bytes B]
 *       [--sbom] [--signature] [--child-only]
 *
 * One image, or an index with --platforms. Layers of equal seeds are equal blobs, so two images
 * share exactly the layers whose seeds they share. --sbom and --signature attach an OCI 1.1
 * referrer and a (fake) legacy cosign tag. --child-only writes the first platform's manifest as
 * the image instead of the index; the referrers then belong to it. Prints the root digest.
 */
function imageCommand(argv) {
  const options = parseArgs(argv, ["sbom", "signature", "child-only"]);
  const image = new Image();
  const seed = one(options, "seed", "e2e");
  const count = int(options, "layers", options.layer ? 0 : 1);
  const bytes = int(options, "layer-bytes", 0);
  const seeds = [...(options.layer ?? [])];
  for (let i = 0; i < count; i++) seeds.push(`${seed}/layer-${i}`);
  const platforms = int(options, "platforms", 0);

  let root;
  if (platforms === 0) {
    root = image.manifest(
      seeds.map((s) => image.layer(s, bytes)),
      PLATFORMS[0],
    );
  } else {
    const manifests = [];
    for (let p = 0; p < (options["child-only"] ? 1 : platforms); p++) {
      const platform = PLATFORMS[p % PLATFORMS.length];
      const layers = seeds.map((s) => image.layer(`${s}/platform-${p}`, bytes));
      manifests.push({ ...image.manifest(layers, platform), platform });
    }
    root = options["child-only"]
      ? { ...manifests[0], platform: undefined }
      : image.json({ schemaVersion: 2, mediaType: OCI_INDEX, manifests });
  }
  const name = (n) => ({ "org.opencontainers.image.ref.name": n });
  const entries = [{ ...root, annotations: name("image") }];
  const empty = () => image.add(Buffer.from("{}"), "application/vnd.oci.empty.v1+json");
  if (options.sbom) {
    entries.push(
      image.json({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST,
        artifactType: "application/vnd.example.sbom+json",
        config: empty(),
        layers: [image.add(Buffer.from(JSON.stringify({ sbom: seed })), "application/json")],
        subject: { mediaType: root.mediaType, digest: root.digest, size: root.size },
      }),
    );
  }
  if (options.signature) {
    const payload = { critical: { image: { "docker-manifest-digest": root.digest } }, seed };
    const signature = image.json({
      schemaVersion: 2,
      mediaType: OCI_MANIFEST,
      config: image.add(Buffer.from(JSON.stringify({ seed })), OCI_CONFIG),
      layers: [image.add(Buffer.from(JSON.stringify(payload)), COSIGN_PAYLOAD)],
    });
    entries.push({ ...signature, annotations: name(`${root.digest.replace(":", "-")}.sig`) });
  }
  image.write(one(options, "out"), entries);
  console.log(root.digest);
}

// --- layouts --------------------------------------------------------------------------------------

/** The digests of a manifest graph in a layout: `{ manifests, blobs }`. */
function layoutGraph(dir, root) {
  const manifests = new Map();
  const blobs = new Map();
  const walk = (digest) => {
    if (manifests.has(digest)) return;
    const document = readJson(blobPath(dir, digest));
    manifests.set(digest, document);
    for (const child of document.manifests ?? []) walk(child.digest);
    for (const blob of [document.config, ...(document.layers ?? [])]) {
      if (blob) blobs.set(blob.digest, blob.size);
    }
  };
  walk(root);
  return { manifests, blobs };
}
const layoutRoot = (dir) => {
  const [first] = readJson(join(dir, "index.json")).manifests;
  // Buildx may wrap the image index into one more index.
  return first.digest;
};

/** layout digest|files|largest-layer|platforms DIR | layout common DIR DIR | layout verify DIR DIGEST */
function layoutCommand([what, dir, other]) {
  if (what === "digest") return console.log(layoutRoot(dir));
  if (what === "verify") {
    // A pulled layout holds the whole graph of DIGEST, and every blob is what its name says.
    const { manifests, blobs } = layoutGraph(dir, other);
    for (const digest of [...manifests.keys(), ...blobs.keys()]) {
      const actual = `sha256:${sha256(readFileSync(blobPath(dir, digest)))}`;
      if (actual !== digest) throw new HelperError(`${digest} has the content of ${actual}`);
    }
    return console.log(`${manifests.size} manifest(s) and ${blobs.size} blob(s) verified`);
  }
  const { manifests, blobs } = layoutGraph(dir, layoutRoot(dir));
  const all = [...manifests.keys(), ...blobs.keys()];
  if (what === "files") return console.log(String(new Set(all).size));
  if (what === "platforms") {
    const root = manifests.get(layoutRoot(dir));
    for (const child of root.manifests ?? []) {
      const { os, architecture } = child.platform ?? {};
      const kind = child.annotations?.["vnd.docker.reference.type"] ?? "image";
      console.log(`${os}/${architecture} ${kind} ${child.digest}`);
    }
    return undefined;
  }
  if (what === "largest-layer") {
    const layers = [...manifests.values()].flatMap((m) => m.layers ?? []);
    const [top] = layers.sort((a, b) => b.size - a.size);
    return console.log(`${top.digest} ${top.size}`);
  }
  if (what === "common") {
    const theirs = layoutGraph(other, layoutRoot(other));
    const known = new Set([...theirs.manifests.keys(), ...theirs.blobs.keys()]);
    for (const digest of new Set(all)) if (known.has(digest)) console.log(digest);
    return undefined;
  }
  throw new HelperError(`unknown layout command ${what}`);
}

// --- verified pulls ---------------------------------------------------------------------------------

/**
 * pull --url U --token-file F --repo R --ref REF [--expect DIGEST]
 *
 * Reads everything a client could: the manifest, those below it, and every config and layer
 * through the redirect (without credentials), and compares each digest. Prints one line.
 */
async function pullCommand(argv) {
  const options = parseArgs(argv);
  const r = registry(options);
  const repo = one(options, "repo");
  const seen = new Set();
  let bytes = 0;
  const started = performance.now();
  const manifest = async (ref) => {
    const res = await r.read(`/v2/${repo}/manifests/${ref}`);
    if (res.status !== 200) throw new HelperError(`manifest ${ref}: ${explain(res)}`);
    const digest = `sha256:${res.sha256}`;
    if (res.headers["docker-content-digest"] !== digest) {
      throw new HelperError(`manifest ${ref}: Docker-Content-Digest is not ${digest}`);
    }
    if (ref.startsWith("sha256:") && ref !== digest) {
      throw new HelperError(`manifest ${ref}: the body has the digest ${digest}`);
    }
    seen.add(digest);
    bytes += res.size;
    const document = JSON.parse(res.body.toString("utf8"));
    for (const child of document.manifests ?? []) {
      if (!seen.has(child.digest)) await manifest(child.digest);
    }
    const blobs = [document.config, ...(document.layers ?? [])].filter((blob) => {
      if (!blob || seen.has(blob.digest)) return false;
      seen.add(blob.digest);
      return true;
    });
    const fetchBlob = async (blob) => {
      const first = await r.read(`/v2/${repo}/blobs/${blob.digest}`);
      if (first.status !== 302 || !first.headers.location) {
        throw new HelperError(`blob ${blob.digest}: ${explain(first)}`);
      }
      const second = await request(first.headers.location);
      if (second.status !== 200 || `sha256:${second.sha256}` !== blob.digest) {
        throw new HelperError(
          `blob ${blob.digest}: storage answered ${second.status}, sha256:${second.sha256}`,
        );
      }
      bytes += second.size;
    };
    const queue = blobs.values();
    const worker = async () => {
      for (const blob of queue) await fetchBlob(blob);
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    return digest;
  };
  const digest = await manifest(one(options, "ref"));
  r.close();
  const expected = one(options, "expect", digest);
  if (digest !== expected) throw new HelperError(`resolved to ${digest}, not to ${expected}`);
  const ms = Math.round(performance.now() - started);
  console.log(`pulled ${digest}: ${seen.size} object(s), ${bytes} bytes, ${ms} ms`);
}

// --- parallel and long runs ---------------------------------------------------------------------------

/**
 * move-tags --url U --token-file F --repo R --tag T --target VERSION=DIGEST... [--rounds N]
 *
 * Moves one tag to every target at the same moment, without retrying: each answer must be 200
 * or 429, and afterwards the tag must be at one of the accepted targets, everywhere the same.
 */
async function moveTagsCommand(argv) {
  const options = parseArgs(argv);
  const r = registry(options);
  const repo = one(options, "repo");
  const tag = one(options, "tag");
  const targets = options.target.map((t) => {
    const at = t.indexOf("=");
    return { version: t.slice(0, at), digest: t.slice(at + 1) };
  });
  const path = `/api/v1/packages/oci/${encodeURIComponent(repo)}`;
  const statuses = {};
  const limited = new Map();
  for (let round = 0; round < int(options, "rounds", 1); round++) {
    const answers = await Promise.all(
      targets.map((target) => r.api("PUT", `${path}/tags/${tag}`, target)),
    );
    const accepted = [];
    answers.forEach((res, i) => {
      statuses[res.status] = (statuses[res.status] ?? 0) + 1;
      if (res.status === 200) accepted.push(targets[i].digest);
      else if (res.status === 429) limited.set(explain(res), res.headers["retry-after"] ?? "none");
      else throw new HelperError(`moving ${tag}: ${explain(res)}`);
    });
    if (accepted.length === 0) continue;
    const served = await r.read(`/v2/${repo}/manifests/${tag}`);
    const digest = served.headers["docker-content-digest"];
    if (served.status !== 200 || !accepted.includes(digest)) {
      throw new HelperError(`${tag} serves ${served.status} ${digest}, no accepted target`);
    }
    const listed = await r.api("GET", path);
    const holders = (listed.json?.versions ?? []).filter((v) => v.oci.tags.includes(tag));
    if (holders.length !== 1 || holders[0].oci.digest !== digest) {
      throw new HelperError(`the listing has ${holders.length} holder(s) of ${tag}, not ${digest}`);
    }
  }
  r.close();
  console.log(`statuses ${JSON.stringify(statuses)}`);
  for (const [text, after] of limited) console.log(`rate limited: ${text} (Retry-After ${after})`);
}

const CHECKPOINTS = [1, 10, 50, 100, 250, 500, 1000, 2500, 5000, 7500, 10_000];
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? null;

/**
 * scale --url U --token-file F --repo R --count N --out FILE
 *
 * Publishes N versions of one tiny layer each through the API. Uploads of the next versions
 * overlap, commits run one after the other (the repository takes about one per second). At each
 * checkpoint it measures the reads. The report is written at every checkpoint.
 */
async function scaleCommand(argv) {
  const options = parseArgs(argv);
  const r = registry(options);
  const repo = one(options, "repo");
  const count = int(options, "count");
  const out = one(options, "out");
  const limited = [];
  const failed = [];
  const report = { repo, count, rows: [], rateLimited: 0, serverErrors: failed, complete: false };
  let window = { init: [], put: [], commit: [], since: performance.now(), from: 0 };

  const prepare = async (n) => {
    const image = new Image();
    const root = image.manifest([image.layer(`scale/${n}`, 0)], PLATFORMS[0]);
    const manifest = JSON.parse(image.blobs.get(root.digest).toString("utf8"));
    const role = (d) =>
      d === root.digest ? "manifest" : d === manifest.config.digest ? "config" : "layer";
    const files = [...image.blobs].map(([digest, bytes]) => ({
      name: digest.replace(":", "-"),
      size: bytes.length,
      sha256: digest.slice(7),
      role: role(digest),
    }));
    const init = await patiently(
      () =>
        r.api("POST", "/api/v1/publish/init", {
          eco: "oci",
          name: repo,
          version: `1.0.${n}`,
          files,
          manifest: {
            root: root.digest,
            manifests: [
              {
                digest: root.digest,
                mediaType: OCI_MANIFEST,
                body: image.blobs.get(root.digest).toString("base64"),
              },
            ],
          },
        }),
      limited,
      30,
      failed,
    );
    if (init.status !== 200) throw new HelperError(`init of 1.0.${n}: ${explain(init)}`);
    const started = performance.now();
    await Promise.all(
      init.json.uploads.map(async (upload) => {
        const body = image.blobs.get(upload.name.replace("-", ":"));
        for (let attempt = 1; ; attempt++) {
          const put = await request(upload.putUrl, {
            method: "PUT",
            headers: upload.headers,
            body,
          });
          if (put.status === 200) return;
          if (attempt === 4) {
            const detail = scrub(put.body.toString("utf8")).slice(0, 200);
            throw new HelperError(`upload for 1.0.${n}: storage answered ${put.status} ${detail}`);
          }
          await sleep(500 * attempt);
        }
      }),
    );
    window.init.push(init.ms);
    window.put.push(Math.round(performance.now() - started));
    return { n, digest: root.digest, uploadId: init.json.uploadId };
  };

  const measure = async (last) => {
    const times = {};
    const reads = {
      tagsList: `/v2/${repo}/tags/list`,
      tagsPage: `/v2/${repo}/tags/list?n=100`,
      byVersion: `/v2/${repo}/manifests/1.0.${last.n}`,
      byLatest: `/v2/${repo}/manifests/latest`,
      byDigest: `/v2/${repo}/manifests/${last.digest}`,
      blobHead: `/v2/${repo}/blobs/${last.digest}`,
      packages: "/api/v1/packages",
      package: `/api/v1/packages/oci/${encodeURIComponent(repo)}`,
    };
    for (const [name, path] of Object.entries(reads)) {
      const samples = [];
      for (let i = 0; i < 5; i++) {
        const res = await (name === "blobHead"
          ? r.read(path, { method: "HEAD" })
          : path.startsWith("/api/")
            ? r.api("GET", path)
            : r.read(path));
        if (res.status !== 200) throw new HelperError(`${name} at ${last.n}: ${explain(res)}`);
        if (name === "byLatest" && res.headers["docker-content-digest"] !== last.digest) {
          throw new HelperError(`latest is not 1.0.${last.n}`);
        }
        if (name === "tagsList") {
          const names = JSON.parse(res.body.toString("utf8")).tags.length;
          // Every version, and the automatic tags 1, 1.0 and latest.
          if (names !== last.n + 3) throw new HelperError(`${names} names at ${last.n} versions`);
        }
        samples.push(res.ms);
      }
      times[name] = median(samples);
    }
    const versions = last.n - window.from;
    const row = {
      versions: last.n,
      perVersion: Math.round((performance.now() - window.since) / versions),
      init: median(window.init),
      put: median(window.put),
      commit: median(window.commit),
      ...times,
    };
    report.rows.push(row);
    report.rateLimited = limited.length;
    report.rateLimitAnswers = [...new Set(limited.map((l) => JSON.stringify(l)))].map((l) =>
      JSON.parse(l),
    );
    writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
    window = { init: [], put: [], commit: [], since: performance.now(), from: last.n };
  };

  try {
    const ahead = [];
    let next = 1;
    const fill = () => {
      while (ahead.length < 4 && next <= count) {
        const pending = prepare(next++);
        pending.catch(() => undefined); // reported when it is awaited
        ahead.push(pending);
      }
    };
    fill();
    while (ahead.length > 0) {
      const ready = await ahead.shift();
      fill();
      const commit = await patiently(
        () => r.api("POST", "/api/v1/publish/commit", { uploadId: ready.uploadId }),
        limited,
        30,
        failed,
      );
      if (commit.status !== 201)
        throw new HelperError(`commit of 1.0.${ready.n}: ${explain(commit)}`);
      window.commit.push(commit.ms);
      if (CHECKPOINTS.includes(ready.n) || ready.n === count) await measure(ready);
    }
    report.complete = true;
  } finally {
    r.close();
    writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
    printScale(report);
  }
}

function printScale(report) {
  const names = [
    ["versions", "versions"],
    ["perVersion", "ms/version"],
    ["init", "init"],
    ["put", "uploads"],
    ["commit", "commit"],
    ["tagsList", "tags/list"],
    ["tagsPage", "tags?n=100"],
    ["byVersion", "by version"],
    ["byLatest", "by latest"],
    ["byDigest", "by digest"],
    ["blobHead", "blob HEAD"],
    ["packages", "packages"],
    ["package", "package"],
  ];
  const line = (cells) => cells.map((c) => String(c).padStart(11)).join("");
  console.log(line(names.map(([, title]) => title)));
  for (const row of report.rows) console.log(line(names.map(([key]) => row[key])));
  console.log(`medians in ms; ${report.rateLimited} answer(s) were 429 and were repeated`);
  const failed = report.serverErrors ?? [];
  console.log(`${failed.length} answer(s) of init or commit were 500 or above and were repeated`);
  for (const failure of failed.slice(0, 20)) console.log(`  ${failure.at} ${failure.answer}`);
}

// --- the bucket, through the S3 API ---------------------------------------------------------------------

const hmac = (key, text) => createHmac("sha256", key).update(text).digest();
/** Percent-encodes everything but the unreserved characters, as SigV4 wants it. */
const s3Encode = (text) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** The headers of a request signed with SigV4 (`Authorization`), region and time injected. */
function signS3({ method, url, headers = {}, payload, id, secret, region = "auto", now }) {
  const time = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const scope = `${time.slice(0, 8)}/${region}/s3/aws4_request`;
  const all = { ...headers, host: url.host, "x-amz-content-sha256": payload, "x-amz-date": time };
  const names = Object.keys(all).sort();
  const query = [...url.searchParams]
    .map(([k, v]) => `${s3Encode(k)}=${s3Encode(v)}`)
    .sort()
    .join("&");
  const canonical = [
    method,
    url.pathname,
    query,
    ...names.map((name) => `${name}:${all[name]}`),
    "",
    names.join(";"),
    payload,
  ].join("\n");
  let key = `AWS4${secret}`;
  for (const part of scope.split("/")) key = hmac(key, part);
  const signature = hmac(
    key,
    ["AWS4-HMAC-SHA256", time, scope, sha256(canonical)].join("\n"),
  ).toString("hex");
  delete all.host; // node sets the same one
  all.authorization = `AWS4-HMAC-SHA256 Credential=${id}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  return all;
}

const DURABLE = ["pkg", "blobs", "state"];

/**
 * The objects of one repository of the run, and nothing else: every key that is read, listed,
 * written or deleted passes `own`. The config file has the endpoint, bucket, key id and secret,
 * one per line.
 */
function repositoryObjects(options) {
  const [endpoint, bucket, id, secret] = readFileSync(one(options, "config"), "utf8").split("\n");
  const repo = one(options, "repo");
  if (!/^e2e-\d{14}\/restore(-[a-z]+)?$/.test(repo)) {
    throw new HelperError(`${repo} is not a repository of the restore section`);
  }
  const encoded = repo.replace("/", "__");
  const prefixes = {
    pkg: `oci/pkg/${encoded}/`,
    blobs: `oci/blobs/${encoded}/`,
    index: `oci/index/${encoded}/`,
  };
  const single = { state: `oci/state/${encoded}.json`, gc: `oci/gc/${encoded}.json` };
  const own = (key) => {
    const inside = Object.values(prefixes).some((p) => key.startsWith(p));
    if ((!inside && !Object.values(single).includes(key)) || /(^|\/)\.{1,2}(\/|$)/.test(key)) {
      throw new HelperError("refused to touch a key outside the repository");
    }
    return key;
  };
  const base = `${endpoint.replace(/\/+$/, "")}/${s3Encode(bucket)}`;

  const send = async (method, path, { query = "", headers = {}, body } = {}) => {
    const url = new URL(`${base}${path}${query}`);
    const payload = sha256(body ?? "");
    for (let attempt = 1; ; attempt++) {
      const signed = signS3({ method, url, headers, payload, id, secret, now: new Date() });
      const res = await request(url, { method, headers: signed, body });
      const again = res.status === 429 || res.status >= 500;
      if (!again || attempt === 5) return res;
      await sleep(1000 * attempt);
    }
  };
  const failed = (what, res) => {
    // The message of a signature error quotes the request, so only the code is shown.
    const code = /<Code>(\w+)<\/Code>/.exec(res.body.toString("utf8"))?.[1] ?? "";
    return new HelperError(`${what}: the bucket answered ${res.status} ${code}`);
  };
  const path = (key) => `/${own(key).split("/").map(s3Encode).join("/")}`;
  const checked = async (method, key, options) => {
    const res = await send(method, path(key), options);
    if (res.status >= 300) throw failed(`${method} ${key}`, res);
    return res;
  };

  return {
    repo,
    single,
    get: (key) => checked("GET", key),
    /** As a simple tool restores: the bytes and nothing else. */
    put: (key, body) => checked("PUT", key, { body }),
    delete: (key) => checked("DELETE", key),
    /** Whether the bucket reports a stored SHA-256 of the object. */
    async hasChecksum(key) {
      const headers = { "x-amz-checksum-mode": "ENABLED" };
      const res = await checked("HEAD", key, { headers });
      return res.headers["x-amz-checksum-sha256"] !== undefined;
    },
    async list(kind) {
      if (single[kind] !== undefined) {
        const res = await send("HEAD", path(single[kind]));
        if (res.status === 404) return [];
        if (res.status !== 200) throw failed(`HEAD ${single[kind]}`, res);
        return [single[kind]];
      }
      const keys = [];
      for (let token; ;) {
        const query = new URLSearchParams({ "list-type": "2", prefix: prefixes[kind] });
        if (token !== undefined) query.set("continuation-token", token);
        const res = await send("GET", "", { query: `?${query}` });
        if (res.status !== 200) throw failed("the listing", res);
        const text = res.body.toString("utf8");
        for (const [, key] of text.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(own(key));
        token = /<NextContinuationToken>([^<]*)</.exec(text)?.[1];
        if (!/<IsTruncated>true</.test(text)) return keys;
        if (token === undefined) throw new HelperError("the listing cannot be continued");
      }
    },
  };
}

/** Runs `work` on every item, 8 at a time. */
async function each(items, work) {
  const queue = items.values();
  const worker = async () => {
    for (const item of queue) await work(item);
  };
  await Promise.all(Array.from({ length: 8 }, worker));
}

/** A backup is a directory with numbered files; index.json has their keys, sizes and hashes. */
const readBackup = (dir) =>
  readJson(join(dir, "index.json")).map((entry) => {
    const body = readFileSync(join(dir, entry.file));
    if (sha256(body) !== entry.sha256) throw new HelperError(`the backup of ${entry.key} changed`);
    return { ...entry, body };
  });

/**
 * s3 count|backup|wipe|restore|checksums|drop-state|stale-scan|drop-scan
 *    --config FILE --repo R [--dir BACKUP] [--corrupt HEX]
 *
 * wipe and drop-state delete only what the backup in --dir has (and the index, which can be
 * rebuilt). --corrupt restores the blob of that digest with other bytes of the same length.
 */
async function s3Command([action, ...argv]) {
  const options = parseArgs(argv);
  const objects = repositoryObjects(options);
  const listAll = async (kinds) => (await Promise.all(kinds.map(objects.list))).flat();

  if (action === "count") {
    for (const kind of [...DURABLE, "index", "gc"]) {
      console.log(`${kind} ${(await objects.list(kind)).length}`);
    }
  } else if (action === "backup") {
    const dir = one(options, "dir");
    mkdirSync(dir, { recursive: true });
    const entries = [];
    // The state first, as the deployment guide says.
    const keys = [...(await objects.list("state")), ...(await listAll(["pkg", "blobs"]))];
    await each([...keys.entries()], async ([i, key]) => {
      const { body, sha256: hex } = await objects.get(key);
      const named = /^oci\/blobs\/[^/]+\/sha256\/([0-9a-f]{64})\//.exec(key)?.[1];
      if (named !== undefined && named !== hex) throw new HelperError(`${key} has other bytes`);
      writeFileSync(join(dir, String(i)), body);
      entries[i] = { key, file: String(i), size: body.length, sha256: hex };
    });
    writeFileSync(join(dir, "index.json"), JSON.stringify(entries));
    console.log(`${entries.length} object(s) backed up`);
  } else if (action === "wipe" || action === "drop-state") {
    const saved = new Set(readBackup(one(options, "dir")).map(({ key }) => key));
    const keys = await listAll(action === "wipe" ? DURABLE : ["state"]);
    const unsaved = keys.filter((key) => !saved.has(key));
    if (unsaved.length > 0) throw new HelperError(`not in the backup: ${unsaved.join(", ")}`);
    if (keys.length === 0) throw new HelperError("there is nothing to delete");
    if (action === "wipe") keys.push(...(await listAll(["index", "gc"])));
    await each(keys, objects.delete);
    console.log(`${keys.length} object(s) deleted`);
  } else if (action === "restore") {
    const corrupt = one(options, "corrupt", "");
    const entries = readBackup(one(options, "dir"));
    let corrupted = 0;
    await each(entries, async ({ key, body }) => {
      if (corrupt !== "" && key.includes(`/sha256/${corrupt}/`)) {
        body[body.length >> 1] ^= 0xff;
        corrupted += 1;
      }
      await objects.put(key, body);
    });
    if (corrupt !== "" && corrupted !== 1) throw new HelperError(`${corrupted} blobs corrupted`);
    console.log(`${entries.length} object(s) restored, ${corrupted} of them with other bytes`);
  } else if (action === "checksums") {
    const keys = await objects.list("blobs");
    let stored = 0;
    await each(keys, async (key) => {
      if (await objects.hasChecksum(key)) stored += 1;
    });
    console.log(`${stored} of ${keys.length}`);
  } else if (action === "stale-scan") {
    // What a collection before the loss might have left: nothing it lists is referenced, and no
    // referrer has an owner. Only the epoch tells that it is of another history.
    const saved = readBackup(one(options, "dir"));
    const { key, body } = saved.find((entry) => entry.key === objects.single.state);
    const state = JSON.parse(body.toString("utf8"));
    const strip = `oci/blobs/${objects.repo.replace("/", "__")}/`;
    const versions = Object.keys(state.versions).sort();
    const scan = {
      epoch: state.epoch,
      start: 1,
      after: versions.at(-1),
      unreferenced: saved
        .filter((entry) => entry.key.startsWith(strip))
        .map((entry) => entry.key.slice(strip.length)),
      unowned: Object.values(state.versions).map(({ digest }) => digest),
      links: [],
    };
    await objects.put(objects.single.gc, Buffer.from(JSON.stringify(scan)));
    console.log(`the scan of ${key} before the loss: ${scan.unreferenced.length} blob(s)`);
  } else if (action === "drop-scan") {
    await objects.delete(objects.single.gc);
  } else {
    throw new HelperError(`unknown s3 command ${action}`);
  }
}

// --- small things for bash -----------------------------------------------------------------------------

/** get FILE PATH: a value of a JSON document; a list prints one item per line, `#` its length. */
function getCommand([file, path]) {
  let value = readJson(file);
  for (const key of path.split(".")) {
    value = key === "#" ? value?.length : value?.[key];
  }
  if (value === undefined || value === null) process.exit(1);
  for (const item of Array.isArray(value) ? value : [value]) {
    console.log(typeof item === "object" ? JSON.stringify(item) : String(item));
  }
}

/** oci-packages FILE PREFIX: the repositories below PREFIX/ in a package listing. */
function packagesCommand([file, prefix]) {
  for (const p of readJson(file).packages) {
    if (p.eco === "oci" && p.name.startsWith(`${prefix}/`)) console.log(p.name);
  }
}

/** credentials FILE PREFIX: the credentials PREFIX-… in a listing. */
function credentialsCommand([file, prefix]) {
  for (const c of readJson(file).credentials) {
    if (c.project.startsWith(`${prefix}-`)) console.log(c.project);
  }
}

/** r2-errors FILE: the distinct R2 errors `(<code>)` in the logs of `wrangler tail`. */
function r2ErrorsCommand([file]) {
  const found = new Set();
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  for (const match of text.matchAll(/[^"\\]{0,160}\(10\d{3}\)/g)) found.add(scrub(match[0]));
  for (const line of found) console.log(line);
}

/** hash FILE: streamed SHA-256. */
async function hashCommand([file]) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  console.log(`sha256:${hash.digest("hex")}`);
}

/** meta OUT.json KEY=VALUE... */
function metaCommand([out, ...pairs]) {
  const entries = pairs.map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]);
  writeFileSync(out, JSON.stringify(Object.fromEntries(entries)));
}

/** report RECORDS.tsv META.json LOGS-DIR OUT.json */
function reportCommand([records, meta, logs, out]) {
  const results = [];
  for (const line of readFileSync(records, "utf8").split("\n")) {
    if (!line) continue;
    const [section, id, result, ms, title, reason, log] = line.split("\t");
    const path = log ? join(logs, log) : "";
    const output = path && existsSync(path) ? readFileSync(path, "utf8").trim() : "";
    const notes = output
      .split("\n")
      .filter((l) => l.startsWith("NOTE: "))
      .map((l) => l.slice(6));
    results.push({
      section,
      id,
      result,
      ms: ms === "" ? null : Number(ms),
      title,
      ...(reason ? { reason } : {}),
      ...(notes.length ? { notes } : {}),
      ...(result === "FAIL" ? { output: output.slice(-6000) } : {}),
      ...(log ? { log: `${basename(logs)}/${log}` } : {}),
    });
  }
  const count = (r) => results.filter((x) => x.result === r).length;
  const totals = { pass: count("PASS"), fail: count("FAIL"), skip: count("SKIP") };
  const extra = {};
  for (const name of existsSync(logs) ? readdirSync(logs) : []) {
    if (name.endsWith(".json")) extra[name.slice(0, -5)] = readJson(join(logs, name));
  }
  const report = { ...readJson(meta), finishedAt: new Date().toISOString(), totals, results };
  writeFileSync(out, JSON.stringify({ ...report, ...extra }, null, 2) + "\n");
}

const COMMANDS = {
  now: () => console.log(String(Date.now())),
  image: imageCommand,
  layout: layoutCommand,
  pull: pullCommand,
  "move-tags": moveTagsCommand,
  scale: scaleCommand,
  s3: s3Command,
  get: getCommand,
  "oci-packages": packagesCommand,
  credentials: credentialsCommand,
  "r2-errors": r2ErrorsCommand,
  hash: hashCommand,
  meta: metaCommand,
  report: reportCommand,
};

const [name, ...rest] = process.argv.slice(2);
try {
  if (!COMMANDS[name]) {
    throw new HelperError(`usage: helper.mjs ${Object.keys(COMMANDS).join("|")} ...`);
  }
  await COMMANDS[name](rest);
} catch (error) {
  console.error(`${name}: ${scrub(error instanceof HelperError ? error.message : error.stack)}`);
  process.exit(1);
}
