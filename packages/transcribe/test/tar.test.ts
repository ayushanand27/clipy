import { describe, expect, it } from "vitest";
import { readTar } from "../src/tar.js";

interface HeaderFields {
  name: string;
  size: number;
  type: string;
  prefix?: string;
}

/** One 512-byte ustar header, checksum included. */
function header({ name, size, type, prefix = "" }: HeaderFields): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, "ascii");
  h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii");
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  h.write("00000000000\0", 136, "ascii");
  h.write(type, 156, 1, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  h.write(prefix, 345, 155, "utf8");
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return h;
}

/** Data padded with zeros to a whole number of 512-byte blocks. */
function padded(data: Buffer): Buffer {
  return Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

function entry(fields: Omit<HeaderFields, "size">, data: Buffer | string = ""): Buffer {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  return Buffer.concat([header({ ...fields, size: body.length }), padded(body)]);
}

/** A pax record: "<length> <key>=<value>\n", where the length counts itself. */
function paxRecord(key: string, value: string): string {
  const rest = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(rest) + 1;
  while (String(len).length + Buffer.byteLength(rest) !== len) len++;
  return `${len}${rest}`;
}

/** Entries followed by the two zero blocks that end an archive. */
function archive(...entries: Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(1024)]);
}

function read(buf: Buffer): { name: string; text: string }[] {
  return [...readTar(buf)].map((e) => ({ name: e.name, text: e.data.toString("utf8") }));
}

describe("readTar", () => {
  it("reads a plain ustar file", () => {
    const buf = archive(entry({ name: "model/tokens.txt", type: "0" }, "hello tokens"));
    expect(read(buf)).toEqual([{ name: "model/tokens.txt", text: "hello tokens" }]);
  });

  it("returns exactly the file's bytes when the data spans several blocks", () => {
    const data = Buffer.alloc(1300);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    const buf = archive(entry({ name: "big.bin", type: "0" }, data), entry({ name: "after.txt", type: "0" }, "next"));
    const entries = [...readTar(buf)];
    expect(entries.map((e) => e.name)).toEqual(["big.bin", "after.txt"]);
    expect(entries[0].data.equals(data)).toBe(true);
    expect(entries[1].data.toString()).toBe("next");
  });

  it("strips a leading ./ from the name", () => {
    const buf = archive(entry({ name: "./encoder.onnx", type: "0" }, "enc"));
    expect(read(buf)).toEqual([{ name: "encoder.onnx", text: "enc" }]);
  });

  it("joins the ustar prefix field to the name", () => {
    const buf = archive(entry({ name: "decoder.onnx", prefix: "sherpa-onnx-model/int8", type: "0" }, "dec"));
    expect(read(buf)).toEqual([{ name: "sherpa-onnx-model/int8/decoder.onnx", text: "dec" }]);
  });

  it("treats a NUL type flag as a regular file", () => {
    const buf = archive(entry({ name: "old-style.txt", type: "\0" }, "v7"));
    expect(read(buf)).toEqual([{ name: "old-style.txt", text: "v7" }]);
  });

  it("uses a GNU long name (type L) for the next entry only", () => {
    const long = `${"d".repeat(120)}/joiner.onnx`;
    const buf = archive(
      entry({ name: "././@LongLink", type: "L" }, `${long}\0`),
      entry({ name: long.slice(0, 100), type: "0" }, "joiner"),
      entry({ name: "short.txt", type: "0" }, "short"),
    );
    expect(read(buf)).toEqual([
      { name: long, text: "joiner" },
      { name: "short.txt", text: "short" },
    ]);
  });

  it("uses a pax path= record (type x) for the next entry only", () => {
    const long = `${"p".repeat(130)}/tokens.txt`;
    const buf = archive(
      entry({ name: "PaxHeaders/tokens.txt", type: "x" }, paxRecord("mtime", "1700000000.5") + paxRecord("path", long)),
      entry({ name: "truncated-name", type: "0" }, "tokens"),
      entry({ name: "plain.txt", type: "0" }, "plain"),
    );
    expect(read(buf)).toEqual([
      { name: long, text: "tokens" },
      { name: "plain.txt", text: "plain" },
    ]);
  });

  it("skips a pax global header (type g) without renaming anything", () => {
    const buf = archive(
      entry({ name: "pax_global_header", type: "g" }, paxRecord("path", "should-not-be-used.txt")),
      entry({ name: "real.txt", type: "0" }, "real"),
    );
    expect(read(buf)).toEqual([{ name: "real.txt", text: "real" }]);
  });

  it("skips directories", () => {
    const buf = archive(
      entry({ name: "model/", type: "5" }),
      entry({ name: "model/tokens.txt", type: "0" }, "t"),
      entry({ name: "model/sub/", type: "5" }),
    );
    expect(read(buf)).toEqual([{ name: "model/tokens.txt", text: "t" }]);
  });

  it("stops reading at the first zero block", () => {
    const buf = Buffer.concat([
      entry({ name: "first.txt", type: "0" }, "one"),
      Buffer.alloc(512),
      entry({ name: "after-end.txt", type: "0" }, "never"),
      Buffer.alloc(1024),
    ]);
    expect(read(buf)).toEqual([{ name: "first.txt", text: "one" }]);
  });

  it("reads nothing from an empty archive", () => {
    expect(read(Buffer.alloc(1024))).toEqual([]);
    expect(read(Buffer.alloc(0))).toEqual([]);
  });
});
