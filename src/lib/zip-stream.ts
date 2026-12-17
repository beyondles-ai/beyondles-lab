import { crc32 } from "node:zlib";

/**
 * Streamed ZIP writer for the tenant export (docs/FRAME.md 7c, item 4).
 * Stored entries (no compression), ZIP64 everywhere, sizes in a data
 * descriptor after each entry, so only one chunk is in memory at a time.
 * Frame file: a Lab never changes it.
 */
export interface ZipEntry {
  name: string;
  data: Uint8Array | AsyncIterable<Uint8Array>;
}

export interface ZipStreamOptions {
  /**
   * Called when an entry's data fails mid-stream, just before the whole
   * archive is aborted: a cut-off entry must never close normally, or a
   * reader would take the truncated file for a valid one.
   */
  onEntryError?: (name: string, error: unknown) => void;
}

const MAX = 0xffffffff;

/** Normalised relative path, or null when it is unsafe (traversal, absolute, control chars). */
export function safeZipPath(input: string): string | null {
  if (!input || input.length > 1024) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(input)) return null;
  if (input.startsWith("/") || /^[a-zA-Z]:/.test(input)) return null;
  const parts: string[] = [];
  for (const part of input.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return null;
    parts.push(part);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}
function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}
function u64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

interface Written {
  name: Buffer;
  crc: number;
  size: number;
  offset: number;
}

// Flags: bit 3 (sizes in data descriptor) + bit 11 (UTF-8 names).
const FLAGS = 0x0808;
const VERSION = 45;

function localHeader(name: Buffer): Buffer {
  const extra = Buffer.concat([u16(0x0001), u16(16), u64(0), u64(0)]);
  return Buffer.concat([
    u32(0x04034b50), u16(VERSION), u16(FLAGS), u16(0), u16(0), u16(0x21),
    u32(0), u32(MAX), u32(MAX), u16(name.length), u16(extra.length), name, extra,
  ]);
}

function centralHeader(e: Written): Buffer {
  const extra = Buffer.concat([u16(0x0001), u16(24), u64(e.size), u64(e.size), u64(e.offset)]);
  return Buffer.concat([
    u32(0x02014b50), u16(VERSION), u16(VERSION), u16(FLAGS), u16(0), u16(0), u16(0x21),
    u32(e.crc), u32(MAX), u32(MAX), u16(e.name.length), u16(extra.length), u16(0),
    u16(0), u16(0), u32(0), u32(MAX), e.name, extra,
  ]);
}

async function* bytesOf(data: ZipEntry["data"]): AsyncIterable<Uint8Array> {
  if (data instanceof Uint8Array) yield data;
  else yield* data;
}

async function* zipChunks(entries: AsyncIterable<ZipEntry>, options: ZipStreamOptions): AsyncIterable<Uint8Array> {
  const written: Written[] = [];
  let offset = 0;
  for await (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const header = localHeader(name);
    const start = offset;
    yield header;
    offset += header.length;
    let crc = 0;
    let size = 0;
    try {
      for await (const chunk of bytesOf(entry.data)) {
        crc = crc32(chunk, crc);
        size += chunk.length;
        offset += chunk.length;
        yield chunk;
      }
    } catch (error) {
      options.onEntryError?.(entry.name, error);
      throw error;
    }
    const descriptor = Buffer.concat([u32(0x08074b50), u32(crc), u64(size), u64(size)]);
    yield descriptor;
    offset += descriptor.length;
    written.push({ name, crc: crc >>> 0, size, offset: start });
  }
  const cdStart = offset;
  for (const e of written) {
    const c = centralHeader(e);
    yield c;
    offset += c.length;
  }
  const cdSize = offset - cdStart;
  const z64 = offset;
  yield Buffer.concat([
    u32(0x06064b50), u64(44), u16(VERSION), u16(VERSION), u32(0), u32(0),
    u64(written.length), u64(written.length), u64(cdSize), u64(cdStart),
  ]);
  yield Buffer.concat([u32(0x07064b50), u32(0), u64(z64), u32(1)]);
  yield Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(0xffff), u16(0xffff), u32(MAX), u32(MAX), u16(0),
  ]);
}

/**
 * A ReadableStream of the archive; entries are written in the order given.
 * An entry that fails mid-stream errors the stream (the download fails);
 * read a small file fully before handing it over to drop it cleanly instead.
 */
export function zipStream(entries: AsyncIterable<ZipEntry>, options: ZipStreamOptions = {}): ReadableStream<Uint8Array> {
  const iterator = zipChunks(entries, options)[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}
