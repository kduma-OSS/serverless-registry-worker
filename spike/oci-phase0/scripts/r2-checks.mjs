#!/usr/bin/env node
/* global Buffer, console, process -- Node globals; the repo eslint config targets the Worker */
// Checksum and presigned-URL experiments against real R2, then every Worker-side experiment.
//
//   node scripts/r2-checks.mjs [--sizes 1,50] [--big] [--only a,b] [--skip-checks]
//                              [--skip-experiments] [--experiments a,b]
//                              [--experiment-params '{"rate":{"k":50,"p":8}}'] [--keep]
//
// A check that does not meet its expectation is a finding (DIFFERENT), not a failure of this
// script. The exit code is non-zero only when the harness itself could not run.
import { randomBytes, createHash } from "node:crypto";
import { createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HarnessError,
  api,
  apiRaw,
  checksumToHex,
  config,
  main,
  preflight,
  redactUrl,
  request,
  scrub,
  sha256Hex,
  writeResult,
} from "./lib.mjs";

const MIB = 1 << 20;
const EXPERIMENTS = [
  "conditional",
  "rate",
  "commit-gc",
  "two-publishers",
  "presign-cpu",
  "settle-cost",
];

function parseArgs(argv) {
  const args = {
    sizes: [1, 50],
    only: null,
    checks: true,
    experiments: EXPERIMENTS,
    params: {},
    keep: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const list = () =>
      (argv[++i] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    if (a === "--sizes")
      args.sizes = list()
        .map(Number)
        .filter((n) => Number.isFinite(n) && n > 0);
    else if (a === "--big") args.big = true;
    else if (a === "--only") args.only = list();
    else if (a === "--skip-checks") args.checks = false;
    else if (a === "--skip-experiments") args.experiments = [];
    else if (a === "--experiments") args.experiments = list();
    else if (a === "--experiment-params") {
      try {
        args.params = JSON.parse(argv[++i]);
      } catch {
        throw new HarnessError("--experiment-params needs a JSON object keyed by experiment name");
      }
    } else if (a === "--keep") args.keep = true;
    else if (a === "-h" || a === "--help") args.help = true;
    else throw new HarnessError(`unknown option ${a}`);
  }
  if (args.big && !args.sizes.includes(200)) args.sizes.push(200);
  args.sizes.sort((x, y) => x - y);
  return args;
}

const HELP = `usage: node scripts/r2-checks.mjs [options]

  --sizes 1,50          object sizes in MiB of the fallback-hash check (default 1,50)
  --big                 also 200 MiB
  --only a,b            run only the named checks (names as printed)
  --skip-checks         only the Worker experiments
  --skip-experiments    only the R2 checks
  --experiments a,b     subset of: ${EXPERIMENTS.join(", ")}
  --experiment-params J JSON object keyed by experiment name with its parameters, e.g.
                        '{"settle-cost":{"sizes":[50,200,1000]},"rate":{"k":50,"p":8}}'
                        (conditional: n, rounds; rate: k, p; presign-cpu: n; settle-cost: v or
                        sizes; commit-gc: variant, limit, from, r2)
  --keep                leave the scratch objects (x/r2-checks/<run>/) in the bucket`;

const runId = `${new Date()
  .toISOString()
  .replace(/[-:.TZ]/g, "")
  .slice(0, 14)}-${randomBytes(3).toString("hex")}`;
const prefix = `x/r2-checks/${runId}/`;
const checks = [];

/** Raw record of one HTTP exchange, safe to store. */
function exchange(step, res, extra = {}) {
  return {
    step,
    status: res.status,
    code: /<Code>([^<]+)<\/Code>/.exec(res.text ?? "")?.[1] ?? null,
    headers: res.headers,
    body: scrub((res.text ?? "").slice(0, 2000)),
    bytes: res.bytes,
    ...(res.sha256 ? { sha256: res.sha256 } : {}),
    ms: res.ms,
    ...extra,
  };
}

/** A request whose network failure is an observation rather than a crash. */
async function attempt(step, url, opts, extra = {}) {
  try {
    const res = await request(url, opts);
    return exchange(step, res, { url: redactUrl(url), ...extra });
  } catch (error) {
    return {
      step,
      status: null,
      code: null,
      error: scrub(error.message),
      url: redactUrl(url),
      ...extra,
    };
  }
}

async function head(key) {
  const res = await apiRaw("/x/head", { key });
  return {
    step: `head ${key}`,
    status: res.status,
    result: res.json ?? scrub(res.text.slice(0, 500)),
  };
}

const storedSha = (h) => checksumToHex(h.result?.checksums?.sha256);
const brief = (x) =>
  x.status === null ? `network error (${x.error})` : `${x.status}${x.code ? " " + x.code : ""}`;

/**
 * Registers and runs one check. `fn(raw)` pushes raw exchanges and returns
 * `{ pass: true | false | null, observed }`; `null` marks an informational check.
 */
async function check(args, name, question, expected, fn) {
  if (args.only && !args.only.includes(name)) return;
  const entry = { name, question, expected, observed: "", verdict: "ERROR", raw: [] };
  checks.push(entry);
  try {
    const out = await fn(entry.raw);
    entry.observed = out.observed;
    entry.verdict = out.pass === null ? "INFO" : out.pass ? "PASS" : "DIFFERENT";
    if (out.data !== undefined) entry.data = out.data;
  } catch (error) {
    entry.observed = `harness error: ${scrub(error.message)}`;
    entry.error = scrub(error.stack ?? String(error));
  }
  console.log(`  ${entry.verdict.padEnd(9)} ${name}: ${entry.observed}`);
}

async function presignedPut(key, body, sha = sha256Hex(body)) {
  const signed = await api("/x/presign-put", { key, size: body.length, sha256: sha });
  return { signed, sha };
}

/** Writes `size` random bytes to a temp file; returns its path and SHA-256. */
function randomFile(dir, size) {
  return new Promise((resolvePromise, reject) => {
    const path = join(dir, `random-${size}`);
    const out = createWriteStream(path);
    const hash = createHash("sha256");
    let left = size;
    const write = () => {
      while (left > 0) {
        const chunk = randomBytes(Math.min(left, MIB));
        left -= chunk.length;
        hash.update(chunk);
        if (!out.write(chunk)) return void out.once("drain", write);
      }
      out.end();
    };
    out.on("error", reject);
    out.on("finish", () => resolvePromise({ path, sha256: hash.digest("hex") }));
    write();
  });
}

async function runChecks(args, tmp) {
  const body = randomBytes(MIB);
  const sha = sha256Hex(body);
  const keyA = `${prefix}correct`;
  let keyAReady = false;

  await check(
    args,
    "put-correct-stores-sha256",
    "Does R2 store the SHA-256 of a presigned PUT so that head() returns it?",
    "PUT 200; /x/head checksums.sha256 equals the digest",
    async (raw) => {
      const { signed } = await presignedPut(keyA, body);
      const put = await attempt("presigned PUT, correct bytes", signed.url, {
        method: "PUT",
        headers: signed.headers,
        body,
      });
      const h = await head(keyA);
      raw.push({ ...put, sentHeaders: signed.headers }, h);
      keyAReady = put.status === 200 && h.result?.exists === true;
      const stored = storedSha(h);
      return {
        pass: put.status === 200 && stored === sha,
        observed: `PUT ${brief(put)}; head sha256 ${stored === undefined ? "ABSENT" : stored === sha ? "matches" : "DIFFERS"}; checksums present: ${Object.keys(h.result?.checksums ?? {}).join(",") || "none"}`,
      };
    },
  );

  await check(
    args,
    "put-wrong-bytes-same-size",
    "Does R2 enforce the signed checksum against the uploaded bytes?",
    "PUT rejected (4xx) and no object created",
    async (raw) => {
      const key = `${prefix}wrong-bytes`;
      const { signed } = await presignedPut(key, body);
      const put = await attempt("presigned PUT, other bytes of the same size", signed.url, {
        method: "PUT",
        headers: signed.headers,
        body: randomBytes(MIB),
      });
      const h = await head(key);
      raw.push(put, h);
      return {
        pass: put.status >= 400 && put.status < 500 && h.result?.exists === false,
        observed: `PUT ${brief(put)}; object ${h.result?.exists ? "EXISTS" : "absent"}`,
      };
    },
  );

  await check(
    args,
    "put-without-checksum-header",
    "Can an uploader drop x-amz-checksum-sha256 and so skip verification?",
    "PUT rejected (403, the header is signed) and no object created",
    async (raw) => {
      const key = `${prefix}no-checksum-header`;
      const { signed } = await presignedPut(key, body);
      const headers = { ...signed.headers };
      delete headers["x-amz-checksum-sha256"];
      const put = await attempt("presigned PUT without x-amz-checksum-sha256", signed.url, {
        method: "PUT",
        headers,
        body,
      });
      const h = await head(key);
      raw.push(put, h);
      return {
        pass: put.status === 403 && h.result?.exists === false,
        observed: `PUT ${brief(put)}; object ${h.result?.exists ? "EXISTS" : "absent"}`,
      };
    },
  );

  await check(
    args,
    "put-wrong-content-length",
    "Is the signed Content-Length enforced (a longer or shorter body with an honest length)?",
    "both PUTs rejected (403) and no object created",
    async (raw) => {
      const small = randomBytes(1024);
      const out = [];
      for (const [label, sent] of [
        ["longer", Buffer.concat([small, Buffer.from("x")])],
        ["shorter", small.subarray(0, small.length - 1)],
      ]) {
        const key = `${prefix}wrong-length-${label}`;
        const { signed } = await presignedPut(key, small);
        const put = await attempt(`presigned PUT, body one byte ${label} than signed`, signed.url, {
          method: "PUT",
          headers: { ...signed.headers, "content-length": String(sent.length) },
          body: sent,
        });
        const h = await head(key);
        raw.push(put, h);
        out.push({ label, put, exists: h.result?.exists });
      }
      return {
        pass: out.every((o) => o.put.status === 403 && o.exists === false),
        observed: out
          .map((o) => `${o.label}: ${brief(o.put)}, object ${o.exists ? "EXISTS" : "absent"}`)
          .join("; "),
      };
    },
  );

  await check(
    args,
    "reput-same-bytes",
    "What happens when an existing key is written again with the same bytes (fresh URL, and the first URL replayed)?",
    "both 200 (R2 keys are not write-once), SHA-256 still stored",
    async (raw) => {
      const key = `${prefix}reput`;
      const first = await presignedPut(key, body);
      const p1 = await attempt("first PUT", first.signed.url, {
        method: "PUT",
        headers: first.signed.headers,
        body,
      });
      const second = await presignedPut(key, body);
      const p2 = await attempt("PUT again, fresh URL", second.signed.url, {
        method: "PUT",
        headers: second.signed.headers,
        body,
      });
      const p3 = await attempt("PUT again, first URL replayed", first.signed.url, {
        method: "PUT",
        headers: first.signed.headers,
        body,
      });
      const h = await head(key);
      raw.push(p1, p2, p3, h);
      return {
        pass: [p1, p2, p3].every((p) => p.status === 200) && storedSha(h) === sha,
        observed: `first ${brief(p1)}; fresh URL ${brief(p2)}; replayed URL ${brief(p3)}; head sha256 ${storedSha(h) === sha ? "matches" : "DIFFERS/ABSENT"}`,
      };
    },
  );

  await check(
    args,
    "overwrite-different-sha",
    "Can a second presigned URL for the same key replace the object with other content?",
    "200 and the object is replaced (hence the plan's unique object key per upload)",
    async (raw) => {
      const key = `${prefix}overwrite`;
      const first = await presignedPut(key, body);
      const p1 = await attempt("first PUT", first.signed.url, {
        method: "PUT",
        headers: first.signed.headers,
        body,
      });
      const other = randomBytes(MIB);
      const second = await presignedPut(key, other);
      const p2 = await attempt("PUT of other bytes with their own digest", second.signed.url, {
        method: "PUT",
        headers: second.signed.headers,
        body: other,
      });
      const h = await head(key);
      raw.push(p1, p2, h);
      const stored = storedSha(h);
      const now =
        stored === second.sha
          ? "the second content"
          : stored === sha
            ? "the first content"
            : "unknown";
      return {
        pass: p2.status === 200 && stored === second.sha,
        observed: `second PUT ${brief(p2)}; object now holds ${now}`,
      };
    },
  );

  await check(
    args,
    "concurrent-put-same-key",
    "What do two simultaneous PUTs of the same key (10 MiB) answer; is there a 429?",
    "each PUT answers 200 or 429; the stored object is intact",
    async (raw) => {
      const key = `${prefix}concurrent`;
      const big = randomBytes(10 * MIB);
      const bigSha = sha256Hex(big);
      const a = await presignedPut(key, big, bigSha);
      const b = await presignedPut(key, big, bigSha);
      const puts = await Promise.all([
        attempt("concurrent PUT 1", a.signed.url, {
          method: "PUT",
          headers: a.signed.headers,
          body: big,
        }),
        attempt("concurrent PUT 2", b.signed.url, {
          method: "PUT",
          headers: b.signed.headers,
          body: big,
        }),
      ]);
      const h = await head(key);
      raw.push(...puts, h);
      return {
        pass: puts.every((p) => p.status === 200 || p.status === 429) && storedSha(h) === bigSha,
        observed: `statuses ${puts.map(brief).join(" and ")}; head sha256 ${storedSha(h) === bigSha ? "matches" : "DIFFERS/ABSENT"}`,
      };
    },
  );

  await check(
    args,
    "binding-put-without-sha256",
    "What does head() report for an object written without a SHA-256 (binding put)?",
    "no checksums.sha256; /x/hash returns the right digest",
    async (raw) => {
      const key = `${prefix}binding-no-sha`;
      const put = await apiRaw("/x/put", { key, base64: body.toString("base64") });
      const h = await head(key);
      const hash = await apiRaw("/x/hash", { key });
      raw.push(
        {
          step: "/x/put without sha256",
          status: put.status,
          result: put.json ?? scrub(put.text.slice(0, 500)),
        },
        h,
      );
      raw.push({
        step: "/x/hash",
        status: hash.status,
        result: hash.json ?? scrub(hash.text.slice(0, 500)),
        clientMs: hash.ms,
      });
      const stored = storedSha(h);
      return {
        pass: put.status === 200 && stored === undefined && hash.json?.sha256 === sha,
        observed: `put ${put.status}; head sha256 ${stored === undefined ? "absent" : "PRESENT"} (checksums: ${Object.keys(h.result?.checksums ?? {}).join(",") || "none"}); hash ${hash.status} ${hash.json?.sha256 === sha ? "correct" : "WRONG"} in ${hash.json?.ms ?? "?"} ms`,
      };
    },
  );

  for (const [i, mib] of args.sizes.entries()) {
    await check(
      args,
      `restore-without-checksum-${mib}MiB`,
      `After a simulated restore (binding copy without checksum) of ${mib} MiB: is a SHA-256 stored, and what does hashing in the Worker cost?`,
      "copy has no checksums.sha256; /x/hash succeeds with the right digest (its ms is the fallback cost)",
      async (raw) => {
        const size = Math.round(mib * MIB);
        const file = await randomFile(tmp, size);
        const src = `${prefix}restore-src-${mib}`;
        const dst = `${prefix}restore-dst-${mib}`;
        const signed = await api("/x/presign-put", { key: src, size, sha256: file.sha256 });
        const put = await attempt(`presigned PUT of ${mib} MiB`, signed.url, {
          method: "PUT",
          headers: signed.headers,
          bodyFile: file.path,
          timeoutMs: 30 * 60_000,
        });
        rmSync(file.path, { force: true });
        raw.push(put);
        if (put.status !== 200)
          return { pass: false, observed: `source upload failed: ${brief(put)}` };
        const srcHead = await head(src);
        const opts = { timeoutMs: 15 * 60_000 };
        const copy = await apiRaw("/x/copy", { from: src, to: dst, withChecksum: false }, opts);
        const dstHead = await head(dst);
        const hash = await apiRaw("/x/hash", { key: dst }, opts);
        raw.push(srcHead);
        raw.push({
          step: "/x/copy withChecksum:false",
          status: copy.status,
          result: copy.json ?? scrub(copy.text.slice(0, 500)),
          clientMs: copy.ms,
        });
        raw.push(dstHead);
        raw.push({
          step: "/x/hash of the copy",
          status: hash.status,
          result: hash.json ?? scrub(hash.text.slice(0, 500)),
          clientMs: hash.ms,
        });
        const data = {
          mib,
          uploadMs: put.ms,
          copyStatus: copy.status,
          copyClientMs: copy.ms,
          hashStatus: hash.status,
          hashWorkerMs: hash.json?.ms ?? null,
          hashClientMs: hash.ms,
        };
        let kept = "";
        if (i === 0) {
          // Can a restore keep the checksum? Only when the restoring tool passes it along.
          const dst2 = `${prefix}restore-dst-${mib}-with-checksum`;
          const copy2 = await apiRaw("/x/copy", { from: src, to: dst2, withChecksum: true }, opts);
          const head2 = await head(dst2);
          raw.push(
            {
              step: "/x/copy withChecksum:true",
              status: copy2.status,
              result: copy2.json ?? scrub(copy2.text.slice(0, 500)),
            },
            head2,
          );
          data.copyWithChecksumStored = storedSha(head2) === file.sha256;
          kept = `; copy withChecksum:true -> sha256 ${data.copyWithChecksumStored ? "stored" : "NOT stored"}`;
        }
        const stored = storedSha(dstHead);
        return {
          pass:
            copy.status === 200 &&
            stored === undefined &&
            hash.status === 200 &&
            hash.json?.sha256 === file.sha256,
          observed: `copy ${copy.status}; head sha256 ${stored === undefined ? "absent" : "PRESENT"}; hash ${hash.status}${hash.status === 200 ? (hash.json?.sha256 === file.sha256 ? " correct" : " WRONG") : ""} in ${hash.json?.ms ?? "?"} ms (client ${hash.ms} ms)${kept}`,
          data,
        };
      },
    );
  }

  // Presigned GET behaviour, on the object of the first check.
  const getUrl = async (method = "GET") =>
    (await api("/x/presign-read", { key: keyA, method })).url;
  const needA = async () => {
    if (keyAReady) return;
    // The first check was excluded with --only (or failed): write the object through the binding.
    const put = await apiRaw("/x/put", { key: keyA, base64: body.toString("base64"), sha256: sha });
    if (put.status !== 200) throw new HarnessError(`could not create ${keyA}: HTTP ${put.status}`);
    keyAReady = true;
  };
  const pick = (x) =>
    `content-range=${x.headers?.["content-range"] ?? "-"}, accept-ranges=${x.headers?.["accept-ranges"] ?? "-"}, content-type=${x.headers?.["content-type"] ?? "-"}`;

  await check(
    args,
    "get-plain",
    "Does a presigned GET return the bytes and announce range support (Accept-Ranges)?",
    "200, body matches the digest, Accept-Ranges: bytes",
    async (raw) => {
      await needA();
      const get = await attempt("presigned GET", await getUrl(), { hashBody: true, maxBody: 0 });
      delete get.body;
      raw.push(get);
      return {
        pass:
          get.status === 200 &&
          get.sha256 === sha &&
          /bytes/i.test(get.headers?.["accept-ranges"] ?? ""),
        observed: `${brief(get)}; body ${get.sha256 === sha ? "matches" : "DIFFERS"}; ${pick(get)}`,
      };
    },
  );

  await check(
    args,
    "get-with-authorization-header",
    "Does R2 reject a presigned GET that also carries Authorization: Basic (a client that keeps the header across the 302)?",
    "informational: 200 means such clients still work, 4xx means they break",
    async (raw) => {
      await needA();
      const get = await attempt("presigned GET + Authorization: Basic", await getUrl(), {
        headers: {
          authorization: "Basic " + Buffer.from("someone:not-a-real-password").toString("base64"),
        },
        maxBody: 2000,
      });
      if (get.status === 200) delete get.body;
      raw.push(get);
      return { pass: null, observed: brief(get) };
    },
  );

  await check(
    args,
    "get-range",
    "Do presigned GETs honour Range (resume of an interrupted pull)?",
    "206 with Content-Range for bytes=0-99 and for the open-ended bytes=<n>-",
    async (raw) => {
      await needA();
      const first = await attempt("Range: bytes=0-99", await getUrl(), {
        headers: { range: "bytes=0-99" },
        hashBody: true,
      });
      const from = MIB - 4096;
      const tail = await attempt(`Range: bytes=${from}-`, await getUrl(), {
        headers: { range: `bytes=${from}-` },
        hashBody: true,
      });
      delete first.body;
      delete tail.body;
      raw.push(first, tail);
      const ok =
        first.status === 206 &&
        first.headers?.["content-range"] === `bytes 0-99/${MIB}` &&
        first.sha256 === sha256Hex(body.subarray(0, 100)) &&
        tail.status === 206 &&
        tail.headers?.["content-range"] === `bytes ${from}-${MIB - 1}/${MIB}` &&
        tail.sha256 === sha256Hex(body.subarray(from));
      return {
        pass: ok,
        observed: `0-99: ${brief(first)} (${first.headers?.["content-range"] ?? "no Content-Range"}, ${first.bytes} bytes); ${from}-: ${brief(tail)} (${tail.headers?.["content-range"] ?? "no Content-Range"}, ${tail.bytes} bytes)`,
      };
    },
  );

  await check(
    args,
    "get-multi-range",
    "What does a multi-range request (bytes=0-9,20-29) return?",
    "informational: 206 multipart/byteranges, or 200 with the whole object",
    async (raw) => {
      await needA();
      const get = await attempt("Range: bytes=0-9,20-29", await getUrl(), {
        headers: { range: "bytes=0-9,20-29" },
        maxBody: 0,
      });
      delete get.body;
      raw.push(get);
      return { pass: null, observed: `${brief(get)}; ${get.bytes} bytes; ${pick(get)}` };
    },
  );

  await check(
    args,
    "head-on-get-presigned-url",
    "Does a HEAD on a GET-presigned URL work (clients that HEAD after the redirect)?",
    "403 (the method is signed); a HEAD-presigned URL answers 200 with Content-Length",
    async (raw) => {
      await needA();
      const onGet = await attempt("HEAD on a GET-presigned URL", await getUrl("GET"), {
        method: "HEAD",
      });
      const onHead = await attempt("HEAD on a HEAD-presigned URL", await getUrl("HEAD"), {
        method: "HEAD",
      });
      const getOnHead = await attempt("GET on a HEAD-presigned URL", await getUrl("HEAD"), {
        maxBody: 2000,
      });
      if (getOnHead.status === 200) delete getOnHead.body;
      raw.push(onGet, onHead, getOnHead);
      return {
        pass:
          onGet.status === 403 &&
          onHead.status === 200 &&
          onHead.headers?.["content-length"] === String(MIB),
        observed: `HEAD on GET URL ${brief(onGet)}; HEAD on HEAD URL ${brief(onHead)} (content-length ${onHead.headers?.["content-length"] ?? "-"}); GET on HEAD URL ${brief(getOnHead)}`,
      };
    },
  );
}

async function runExperiments(args) {
  const reports = [];
  for (const name of args.experiments) {
    const params = args.params[name] ?? {};
    let entry;
    try {
      const res = await apiRaw(`/x/experiments/${name}`, params, { timeoutMs: 15 * 60_000 });
      entry = {
        name,
        params,
        status: res.status,
        clientMs: res.ms,
        report: res.json ?? scrub(res.text.slice(0, 4000)),
      };
    } catch (error) {
      entry = { name, params, status: null, error: scrub(error.message), report: null };
    }
    // An experiment may page its work (commit-gc replays its schedules on R2 in pages and
    // reports details.r2.next): follow the pages and keep every report.
    const pages = [];
    for (let guard = 0; guard < 60; guard++) {
      const next = entry.status === 200 ? (pages.at(-1) ?? entry).report?.details?.r2?.next : null;
      if (typeof next !== "number") break;
      try {
        const res = await apiRaw(
          `/x/experiments/${name}`,
          { ...params, from: next },
          { timeoutMs: 15 * 60_000 },
        );
        pages.push({
          from: next,
          status: res.status,
          clientMs: res.ms,
          report: res.json ?? scrub(res.text.slice(0, 4000)),
        });
        if (res.status !== 200) break;
      } catch (error) {
        pages.push({ from: next, status: null, error: scrub(error.message), report: null });
        break;
      }
    }
    if (pages.length) entry.pages = pages;
    reports.push(entry);
    const r = entry.report;
    const verdict =
      entry.status === 200 && typeof r === "object" && r !== null
        ? r.ok
          ? "ok"
          : "NOT OK"
        : "ERROR";
    const summary =
      verdict === "ERROR"
        ? `HTTP ${entry.status ?? "-"} ${entry.error ?? (typeof r === "string" ? r.slice(0, 200) : JSON.stringify(r).slice(0, 200))}`
        : r.summary;
    console.log(
      `  ${verdict.padEnd(9)} ${name}: ${scrub(String(summary))}${r?.ms !== undefined ? ` (${r.ms} ms)` : ""}`,
    );
    if (r?.cleanup) console.log(`            ${scrub(String(r.cleanup))}`);
    for (const page of pages) {
      const pr = page.report;
      const pv =
        page.status === 200 && typeof pr === "object" && pr !== null
          ? pr.ok
            ? "ok"
            : "NOT OK"
          : "ERROR";
      const text = pv === "ERROR" ? `HTTP ${page.status ?? "-"} ${page.error ?? ""}` : pr.summary;
      console.log(`  ${pv.padEnd(9)} ${name} (from ${page.from}): ${scrub(String(text))}`);
    }
  }
  return reports;
}

function printTable(rows) {
  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  console.log(`\n${"CHECK".padEnd(34)} ${"VERDICT".padEnd(9)} EXPECTED / OBSERVED`);
  console.log("-".repeat(110));
  for (const c of rows) {
    console.log(`${c.name.padEnd(34)} ${c.verdict.padEnd(9)} expected: ${clip(c.expected, 150)}`);
    console.log(`${"".padEnd(44)} observed: ${clip(c.observed, 300)}`);
  }
}

main(async () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  await preflight();
  const c = config();
  const startedAt = new Date().toISOString();
  let harnessErrors = 0;

  if (args.checks) {
    console.log(`R2 checks against ${c.url} (scratch prefix ${prefix})`);
    const tmp = mkdtempSync(join(tmpdir(), "sreg-oci-spike-"));
    try {
      await runChecks(args, tmp);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      if (!args.keep) {
        const res = await apiRaw("/x/delete", { prefix }).catch(() => null);
        if (res?.status !== 200)
          console.warn(`warning: could not delete ${prefix}; remove it with POST /x/delete`);
      }
    }
    checks.push({
      name: "get-after-expiry",
      question: "Is a presigned URL refused after it expires?",
      expected: "403",
      observed:
        "not run: out of scope (GET URLs live 15 minutes, PUT URLs 10); check by hand if needed",
      verdict: "SKIPPED",
      raw: [],
    });
    printTable(checks);
    const path = writeResult("r2-checks", {
      startedAt,
      finishedAt: new Date().toISOString(),
      target: c.url,
      prefix,
      sizesMiB: args.sizes,
      verdicts:
        "PASS = expectation met, DIFFERENT = expectation not met (a finding), INFO = no expectation, ERROR = the harness failed",
      checks,
    });
    console.log(`\nresult: ${path}`);
    harnessErrors += checks.filter((x) => x.verdict === "ERROR").length;
  }

  if (args.experiments.length) {
    console.log(`\nWorker experiments (${args.experiments.join(", ")})`);
    const reports = await runExperiments(args);
    const path = writeResult("experiments", {
      startedAt,
      finishedAt: new Date().toISOString(),
      target: c.url,
      experiments: reports,
    });
    console.log(`result: ${path}`);
  }

  if (harnessErrors)
    console.error(`\n${harnessErrors} check(s) could not run (ERROR); see the result file`);
  return harnessErrors ? 1 : 0;
});
