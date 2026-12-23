// An independent, deliberately literal SigV4 implementation used to check the module.
const enc = new TextEncoder();
const hex = (b: ArrayBuffer): string =>
  Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
async function hmacRaw(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}
export async function referenceSignature(
  secret: string,
  date: string,
  region: string,
  stringToSign: string,
): Promise<string> {
  const kDate = await hmacRaw(enc.encode("AWS4" + secret), date);
  const kRegion = await hmacRaw(kDate, region);
  const kService = await hmacRaw(kRegion, "s3");
  const kSigning = await hmacRaw(kService, "aws4_request");
  return hex(await hmacRaw(kSigning, stringToSign));
}
export async function sha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}
