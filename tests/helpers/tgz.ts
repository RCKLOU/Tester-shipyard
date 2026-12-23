import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export interface TarEntry {
  name: string;
  data?: string | Buffer;
  /** '0' file (default), '5' directory, '2' symlink. */
  type?: string;
}

function header(name: string, size: number, type: string): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148); // checksum placeholder: eight spaces
  h.write(type, 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

/** A gzip-compressed ustar archive; names are written as given, so a test can include a hostile path. */
export function makeTgz(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    const type = e.type ?? '0';
    parts.push(header(e.name, type === '0' ? data.length : 0, type));
    if (type === '0') {
      parts.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
    }
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

/** Writes `files` as `package/<path>` entries (the layout `npm pack` produces) to `file`. */
export function writeTgz(file: string, files: Record<string, string | Buffer>, prefix = 'package/'): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, makeTgz(Object.entries(files).map(([name, data]) => ({ name: `${prefix}${name}`, data }))));
  return file;
}
