/** The cost of presigning many upload URLs in one request (an `init` of a large image). */
import { presignPut, sha256HexToBase64 } from "../../../../src/core/presign";
import { type Experiment, intParam } from "./index";

export const presignCpu: Experiment = async (env, prefix, params) => {
  const n = intParam(params, "n", 200);
  const sha256Base64 = sha256HexToBase64("ab".repeat(32));
  const started = Date.now();
  let checkpoints = 0;
  let sample = "";
  for (let i = 0; i < n; i++) {
    const { url } = await presignPut({
      endpoint: env.S3_ENDPOINT,
      bucket: env.R2_BUCKET_NAME,
      key: `${prefix}blob-${i}`,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      contentLength: 1024 + i,
      sha256Base64,
    });
    sample = url;
    // Workers freeze the clock between I/O events; a tiny R2 call lets it advance.
    if ((i + 1) % 50 === 0 || i === n - 1) {
      await env.BUCKET.head(`${prefix}clock`);
      checkpoints++;
    }
  }
  const totalMs = Date.now() - started;
  const ok = n === 0 || new URL(sample).searchParams.has("X-Amz-Signature");
  return {
    ok,
    summary: `${n} presigned PUT URLs in ${totalMs} ms wall clock (${n > 0 ? (totalMs / n).toFixed(3) : 0} ms each, including ${checkpoints} R2 head calls)`,
    details: {
      n,
      totalMs,
      perUrlMs: n > 0 ? totalMs / n : 0,
      r2HeadCalls: checkpoints,
      note:
        "Wall clock, not CPU time: Workers only advance Date.now() across I/O, so one R2 head " +
        "is interleaved every 50 URLs and its latency is included. Each URL costs 6 WebCrypto " +
        "calls (1 SHA-256, 5 HMAC). Read the real CPU time from the request's Workers log.",
    },
  };
};
