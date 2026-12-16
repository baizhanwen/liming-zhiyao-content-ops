import busboy from "busboy";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, openAsBlob, readdirSync, unlinkSync } from "node:fs";
import { open, statfs, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { checkSpace } from "./media.mjs";

// Called only after acquiring the installation lock. Never scavenge the media
// store, paths from multipart headers, or files without our private prefix.
export function openUploads(home) {
  const spool = path.join(home, "upload-spool");
  mkdirSync(spool, { recursive: true, mode: 0o700 });
  const verify = () => {
    const info = lstatSync(spool);
    if (!info.isDirectory() || (process.platform !== "win32" && (info.mode & 0o077))) {
      throw new Error("Expected a private upload spool");
    }
  };
  verify();
  for (const entry of readdirSync(spool, { withFileTypes: true })) {
    if (entry.isFile() && /^upload-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.part$/.test(entry.name)) {
      unlinkSync(path.join(spool, entry.name));
    }
  }
  return async function parse(stream, contentType, material) {
    verify();
    if (!/^multipart\/form-data\s*;/i.test(contentType)) throw new Error("Expected multipart");
    const parser = busboy({ headers: { "content-type": contentType }, defParamCharset: "utf8",
      limits: { fields: 32, files: material ? 12000 : 1, fieldSize: material ? 20_000_001 : 65537 } });
    const paths = [], digests = new WeakMap(), form = new FormData();
    let fields = 0, failure, writing = Promise.resolve();
    const dispose = async () => {
      for (const filename of paths.splice(0)) {
        try { await unlink(filename); }
        catch (error) { if (error.code !== "ENOENT") console.warn("Temporary upload cleanup pending"); }
      }
    };
    const reject = error => {
      failure ??= error;
      if (!parser.destroyed) parser.destroy(error);
    };
    parser.on("filesLimit", () => reject(new Error("Too many files")));
    parser.on("fieldsLimit", () => reject(new Error("Too many fields")));
    parser.on("field", (name, value, info) => {
      fields += Buffer.byteLength(value);
      if (info.valueTruncated || fields > (material ? 20_000_000 : 0) + 65536) {
        return reject(Object.assign(new Error("Form field too large"), { code: "LIMIT_FIELD_SIZE" }));
      }
      form.append(name, value);
    });
    parser.on("file", (name, part, info) => {
      part.on("error", reject);
      if (name !== (material ? "media" : "file") || !info.filename) {
        part.resume();
        return;
      }
      // Serialize disk writers, including thousands of tiny parts in one
      // network read. Busboy applies backpressure on the current file.
      writing = writing.then(async () => {
        if (failure) { part.resume(); return; }
        const filename = path.join(spool, "upload-" + randomUUID() + ".part");
        const handle = await open(filename, "wx", 0o600);
        paths.push(filename);
        const digest = createHash("sha256");
        try {
          let size = 0, next = 0;
          for await (const chunk of part) {
            if (size + chunk.length >= next) {
              checkSpace(await statfs(spool), chunk.length);
              next = size + 4 * 1024 * 1024;
            }
            size += chunk.length;
            digest.update(chunk);
            await handle.writeFile(chunk);
          }
        } finally { await handle.close(); }
        const blob = await openAsBlob(filename);
        const file = new File([blob], info.filename, { type: info.mimeType });
        form.append(name, file);
        digests.set(file, digest.digest("hex"));
      }).catch(reject);
    });
    try {
      await pipeline(Readable.fromWeb(stream), parser);
      await writing;
      if (failure) throw failure;
      return Object.assign(form, { dispose, digestOf(file) {
        const value = digests.get(file);
        if (!value) throw new Error("Unrecognized staged file");
        return value;
      } });
    } catch (error) {
      failure ??= error;
      await writing;
      await dispose();
      throw failure;
    }
  };
}
