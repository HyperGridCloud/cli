/**
 * A small streaming tar reader for `hg pull`: regular files only, ustar with
 * PAX (`x`) and GNU long-name (`L`) headers. Nothing is buffered beyond one
 * chunk; the caller consumes each file's body before the next one is read.
 */

const BLOCK = 512;

export interface TarFile {
  path: string;
  size: number;
  mode: number;
}

class ByteReader {
  private chunks: Buffer[] = [];
  private length = 0;
  private ended = false;

  constructor(private readonly source: AsyncIterator<Uint8Array>) {}

  private async fill(wanted: number) {
    while (this.length < wanted && !this.ended) {
      const next = await this.source.next();
      if (next.done) {
        this.ended = true;
      } else if (next.value.length) {
        const chunk = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.length);
        this.chunks.push(chunk);
        this.length += chunk.length;
      }
    }
  }

  /** Exactly `count` bytes, or null at the end of the stream. */
  async read(count: number): Promise<Buffer | null> {
    await this.fill(count);
    if (this.length < count) {
      if (this.length === 0) return null;
      throw new Error('archiwum jest ucięte');
    }
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
    const out = all.subarray(0, count);
    const rest = all.subarray(count);
    this.chunks = rest.length ? [rest] : [];
    this.length = rest.length;
    return out;
  }

  /** Between 1 and `max` bytes. */
  async take(max: number): Promise<Buffer> {
    await this.fill(1);
    const first = this.chunks[0];
    if (!first) throw new Error('archiwum jest ucięte');
    if (first.length <= max) {
      this.chunks.shift();
      this.length -= first.length;
      return first;
    }
    this.chunks[0] = first.subarray(max);
    this.length -= max;
    return first.subarray(0, max);
  }
}

function text(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function octal(block: Buffer, start: number, length: number): number {
  if (block[start]! & 0x80) throw new Error('plik w archiwum jest za duży');
  const value = text(block, start, length).trim();
  return value ? parseInt(value, 8) : 0;
}

function checksumOk(block: Buffer): boolean {
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) {
    sum += index >= 148 && index < 156 ? 32 : block[index]!;
  }
  return sum === octal(block, 148, 8);
}

function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number(data.subarray(offset, space).toString('ascii'));
    if (!Number.isInteger(length) || length <= 0) break;
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals > 0) out[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return out;
}

const padding = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;

/**
 * Calls `onFile` for every regular file with an iterable over its bytes.
 * Whatever the callback leaves unread is skipped.
 */
export async function readTar(
  source: AsyncIterable<Uint8Array>,
  onFile: (file: TarFile, body: AsyncIterable<Buffer>) => Promise<void>,
) {
  const reader = new ByteReader(source[Symbol.asyncIterator]());
  let nextPath: string | null = null;
  let nextSize: number | null = null;

  const readData = async (size: number) => {
    const data = size ? await reader.read(size) : Buffer.alloc(0);
    if (!data) throw new Error('archiwum jest ucięte');
    if (padding(size)) await reader.read(padding(size));
    return data;
  };

  for (;;) {
    const block = await reader.read(BLOCK);
    if (!block || block.every((byte) => byte === 0)) return;
    if (!checksumOk(block)) throw new Error('archiwum jest uszkodzone');

    const type = String.fromCharCode(block[156] || 0x30);
    const size = nextSize ?? octal(block, 124, 12);
    const prefix = text(block, 257, 6) === 'ustar' ? text(block, 345, 155) : '';
    const name = text(block, 0, 100);

    if (type === 'x' || type === 'g') {
      const records = paxRecords(await readData(size));
      if (type === 'x') {
        if (records.path) nextPath = records.path;
        if (records.size) nextSize = Number(records.size);
      }
      continue;
    }
    if (type === 'L') {
      nextPath = (await readData(size)).toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const path = nextPath ?? (prefix ? `${prefix}/${name}` : name);
    nextPath = null;
    nextSize = null;

    if (type !== '0' && type !== '7') {
      // Folders, links and the like carry no data we write.
      await readData(type === '5' ? 0 : size);
      continue;
    }

    let left = size;
    async function* body() {
      while (left > 0) {
        const chunk = await reader.take(Math.min(left, 1 << 20));
        left -= chunk.length;
        yield chunk;
      }
    }
    await onFile({ path, size, mode: octal(block, 100, 8) }, body());
    while (left > 0) left -= (await reader.take(Math.min(left, 1 << 20))).length;
    if (padding(size)) await reader.read(padding(size));
  }
}
