/**
 * The few object-store operations the state document protocol needs, behind one interface with
 * two implementations: the R2 binding, and an in-memory model with the same semantics (a
 * conditional put that loses resolves to `null`; the etag is a hash of the content, as in R2).
 * The model makes exhaustive enumeration cheap; replaying schedules on R2 checks the model.
 */
export interface Stored {
  text: string;
  etag: string;
}

export interface Store {
  get(key: string): Promise<Stored | null>;
  exists(key: string): Promise<boolean>;
  /** With `onlyIfEtag`, writes only when the stored etag matches; `null` when it does not. */
  put(key: string, text: string, onlyIfEtag?: string): Promise<{ etag: string } | null>;
  delete(keys: string[]): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

/** FNV-1a: a content hash is all the model needs from an etag. */
function contentEtag(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0") + text.length.toString(16);
}

export class MemoryStore implements Store {
  constructor(private readonly objects = new Map<string, Stored>()) {}

  clone(): MemoryStore {
    return new MemoryStore(new Map(this.objects));
  }

  async get(key: string): Promise<Stored | null> {
    return this.objects.get(key) ?? null;
  }

  async exists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }

  async put(key: string, text: string, onlyIfEtag?: string): Promise<{ etag: string } | null> {
    if (onlyIfEtag !== undefined && this.objects.get(key)?.etag !== onlyIfEtag) return null;
    const etag = contentEtag(text);
    this.objects.set(key, { text, etag });
    return { etag };
  }

  async delete(keys: string[]): Promise<void> {
    for (const key of keys) this.objects.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

/** The R2 binding under a key prefix, counting operations. */
export class R2Store implements Store {
  operations = 0;

  constructor(
    private readonly bucket: R2Bucket,
    private readonly root: string,
  ) {}

  async get(key: string): Promise<Stored | null> {
    this.operations++;
    const object = await this.bucket.get(this.root + key);
    return object === null ? null : { text: await object.text(), etag: object.etag };
  }

  async exists(key: string): Promise<boolean> {
    this.operations++;
    return (await this.bucket.head(this.root + key)) !== null;
  }

  async put(key: string, text: string, onlyIfEtag?: string): Promise<{ etag: string } | null> {
    this.operations++;
    const object = await this.bucket.put(
      this.root + key,
      text,
      onlyIfEtag === undefined ? {} : { onlyIf: { etagMatches: onlyIfEtag } },
    );
    return object === null ? null : { etag: object.etag };
  }

  async delete(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    this.operations++;
    await this.bucket.delete(keys.map((k) => this.root + k));
  }

  async list(prefix: string): Promise<string[]> {
    this.operations++;
    const page = await this.bucket.list({ prefix: this.root + prefix });
    return page.objects.map((o) => o.key.slice(this.root.length)).sort();
  }
}
