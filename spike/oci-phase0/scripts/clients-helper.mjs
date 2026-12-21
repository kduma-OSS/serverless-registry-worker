#!/usr/bin/env node
/* global console, process -- Node globals; the repo eslint config targets the Worker */
// Helpers of clients.sh (which stays free of jq): JSON report writer and manifest inspection.
//
//   clients-helper.mjs report <records.tsv> <out.json> <meta.json>
//   clients-helper.mjs largest-layer <manifest.json>   -> "child <digest>" | "layer <digest> <size>"
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [command, ...rest] = process.argv.slice(2);

if (command === "report") {
  const [records, out, metaPath] = rest;
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : {};
  const results = [];
  for (const line of existsSync(records) ? readFileSync(records, "utf8").split("\n") : []) {
    if (!line) continue;
    const [tool, check, result, exitCode, expect, commandLine, outputFile] = line.split("\t");
    let output = "";
    if (outputFile && existsSync(outputFile)) {
      // Already scrubbed by clients.sh; keep the end, where clients print their errors.
      output = readFileSync(outputFile, "utf8")
        .split("\n")
        .slice(-60)
        .join("\n")
        .slice(-6000)
        .trim();
    }
    results.push({
      tool,
      check,
      result,
      exitCode: exitCode === "" ? null : Number(exitCode),
      expect,
      command: commandLine,
      output,
    });
  }
  const count = (r) => results.filter((x) => x.result === r).length;
  const report = {
    ...meta,
    finishedAt: new Date().toISOString(),
    legend:
      "PASS = behaved as expected (for expect=fail: failed as it should), FAIL = did not, " +
      "INFO = recorded without expectation, SKIPPED = not run, TIMEOUT = killed by the watchdog",
    totals: {
      pass: count("PASS"),
      fail: count("FAIL"),
      info: count("INFO"),
      skipped: count("SKIPPED"),
      timeout: count("TIMEOUT"),
    },
    results,
  };
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
} else if (command === "largest-layer") {
  const manifest = JSON.parse(readFileSync(rest[0], "utf8"));
  if (Array.isArray(manifest.manifests)) {
    const child =
      manifest.manifests.find((m) => m.platform?.os && m.platform.os !== "unknown") ??
      manifest.manifests[0];
    if (!child) process.exit(1);
    console.log(`child ${child.digest}`);
  } else {
    const layers = [...(manifest.layers ?? [])].sort((a, b) => b.size - a.size);
    if (!layers[0]) process.exit(1);
    console.log(`layer ${layers[0].digest} ${layers[0].size}`);
  }
} else {
  console.error(
    "usage: clients-helper.mjs report <records.tsv> <out.json> <meta.json> | largest-layer <manifest.json>",
  );
  process.exit(2);
}
