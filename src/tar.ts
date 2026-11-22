import { createReadStream } from 'node:fs';
import { pipeline, Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { join } from 'node:path';

/**
 * A minimal ustar writer for regular files, gzipped, streamed: no archive is
 * kept in memory or on disk. Long paths use a PAX header. The declared size is
 * the scanned one; a file that changed since then fails the server's checksum
 * and the whole deployment is refused.
 */

const BLOCK = 512;

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

function header(name: string, size: number, mode: number, type: '0' | 'x', prefix = ''): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, 'utf8');
  block.write(octal(mode, 8), 100, 8, 'ascii');
  block.write(octal(0, 8), 108, 8, 'ascii');
  block.write(octal(0, 8), 116, 8, 'ascii');
  block.write(octal(size, 12), 124, 12, 'ascii');
  block.write(octal(Math.floor(Date.now() / 1000), 12), 136, 12, 'ascii');
  block.fill(' ', 148, 156);
  block.write(type, 156, 1, 'ascii');
  block.write('ustar\0', 257, 6, 'ascii');
  block.write('00', 263, 2, 'ascii');
  block.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return block;
}

/** Splits a path into ustar's prefix (155) and name (100), or returns null. */
function split(path: string): { name: string; prefix: string } | null {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: '' };
  for (let index = path.indexOf('/'); index !== -1; index = path.indexOf('/', index + 1)) {
    const prefix = path.slice(0, index);
    const name = path.slice(index + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  return null;
}

function pax(path: string): Buffer {
  // Each record is "<length> key=value<newline>", where <length> counts itself.
  const record = (key: string, value: string) => {
    const line = ` ${key}=${value}\n`;
    const body = Buffer.byteLength(line);
    let length = body + 1;
    while (String(length).length + body !== length) length = String(length).length + body;
    return `${length}${line}`;
  };
  const data = Buffer.from(record('path', path), 'utf8');
  const padding = (BLOCK - (data.length % BLOCK)) % BLOCK;
  return Buffer.concat([header('PaxHeader', data.length, 0o644, 'x'), data, Buffer.alloc(padding)]);
}

export interface TarEntry {
  path: string;
  size: number;
  exec: boolean;
}

async function* tarStream(root: string, entries: TarEntry[], onBytes: (n: number) => void) {
  for (const entry of entries) {
    const mode = entry.exec ? 0o755 : 0o644;
    const parts = split(entry.path);
    if (parts) {
      yield header(parts.name, entry.size, mode, '0', parts.prefix);
    } else {
      yield pax(entry.path);
      yield header(entry.path.slice(-100), entry.size, mode, '0');
    }
    let written = 0;
    for await (const chunk of createReadStream(join(root, entry.path))) {
      const buffer = chunk as Buffer;
      written += buffer.length;
      if (written > entry.size) throw new Error(`${entry.path} zmienił się w trakcie wysyłania`);
      onBytes(buffer.length);
      yield buffer;
    }
    if (written !== entry.size) throw new Error(`${entry.path} zmienił się w trakcie wysyłania`);
    const padding = (BLOCK - (entry.size % BLOCK)) % BLOCK;
    if (padding) yield Buffer.alloc(padding);
  }
  yield Buffer.alloc(BLOCK * 2);
}

export function tarGz(root: string, entries: TarEntry[], onBytes: (n: number) => void = () => {}) {
  const gzip = createGzip({ level: 6 });
  // `pipeline` passes a read error on to the gzip stream, so the upload fails
  // instead of hanging.
  pipeline(Readable.from(tarStream(root, entries, onBytes)), gzip, () => undefined);
  return gzip;
}
