import { crc32 } from "node:zlib";

import { describe, expect, it } from "vitest";

import { safeZipPath, zipStream, type ZipEntry } from "@/lib/zip-stream";

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

/** Minimal reader: walks the central directory (ZIP64 aware) and returns name -> bytes. */
function readZip(buf: Buffer): Map<string, Buffer> {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(eocd).toBeGreaterThan(0);
  const locator = eocd - 20;
  expect(buf.readUInt32LE(locator)).toBe(0x07064b50);
  const z64 = Number(buf.readBigUInt64LE(locator + 8));
  expect(buf.readUInt32LE(z64)).toBe(0x06064b50);
  const count = Number(buf.readBigUInt64LE(z64 + 32));
  let p = Number(buf.readBigUInt64LE(z64 + 48));
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const crc = buf.readUInt32LE(p + 16);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const extra = p + 46 + nameLen;
    expect(buf.readUInt16LE(extra)).toBe(0x0001);
    const size = Number(buf.readBigUInt64LE(extra + 4));
    const offset = Number(buf.readBigUInt64LE(extra + 20));
    expect(buf.readUInt32LE(offset)).toBe(0x04034b50);
    const lNameLen = buf.readUInt16LE(offset + 26);
    const lExtraLen = buf.readUInt16LE(offset + 28);
    const start = offset + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + size);
    expect(crc32(data) >>> 0).toBe(crc);
    out.set(name, data);
    p = extra + extraLen + commentLen;
  }
  return out;
}

async function* chunks(...parts: string[]): AsyncIterable<Uint8Array> {
  for (const part of parts) yield new TextEncoder().encode(part);
}

describe("zip-stream", () => {
  it("writes a stored ZIP64 archive any reader can walk, entries in order", async () => {
    async function* entries(): AsyncIterable<ZipEntry> {
      yield { name: "export.json", data: new TextEncoder().encode('{"a":1}') };
      yield { name: "files/a.txt", data: chunks("hello ", "world") };
      yield { name: "files/empty.bin", data: new Uint8Array(0) };
    }
    const zip = readZip(await collect(zipStream(entries())));
    expect([...zip.keys()]).toEqual(["export.json", "files/a.txt", "files/empty.bin"]);
    expect(zip.get("files/a.txt")?.toString()).toBe("hello world");
    expect(zip.get("files/empty.bin")?.length).toBe(0);
  });

  it("reports a file that fails while streaming and still closes the archive", async () => {
    const failed: string[] = [];
    async function* broken(): AsyncIterable<Uint8Array> {
      yield new TextEncoder().encode("part");
      throw new Error("storage gone");
    }
    async function* entries(): AsyncIterable<ZipEntry> {
      yield { name: "files/bad.txt", data: broken() };
      yield { name: "files/ok.txt", data: chunks("ok") };
    }
    const zip = readZip(await collect(zipStream(entries(), { onEntryError: (n) => failed.push(n) })));
    expect(failed).toEqual(["files/bad.txt"]);
    expect(zip.get("files/ok.txt")?.toString()).toBe("ok");
  });

  it("normalises paths and refuses traversal, absolute paths and control characters", () => {
    expect(safeZipPath("reports/2026/a.pdf")).toBe("reports/2026/a.pdf");
    expect(safeZipPath("reports//a.pdf")).toBe("reports/a.pdf");
    expect(safeZipPath("./a.pdf")).toBe("a.pdf");
    expect(safeZipPath("../etc/passwd")).toBeNull();
    expect(safeZipPath("a/../../b")).toBeNull();
    expect(safeZipPath("/abs")).toBeNull();
    expect(safeZipPath("C:/x")).toBeNull();
    expect(safeZipPath("a\\b")).toBeNull();
    expect(safeZipPath("a\u0000b")).toBeNull();
    expect(safeZipPath("")).toBeNull();
  });
});
