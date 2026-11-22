import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { planClean, planPull, scanProject, storablePath } from '../src/project.js';
import { tarGz } from '../src/tar.js';
import { readTar } from '../src/untar.js';
import { files, plural } from '../src/ui.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function project(entries: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'hg-pull-'));
  for (const [path, content] of Object.entries(entries)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

describe('tar reader', () => {
  it('reads back what the writer produced, long paths included', async () => {
    const long = `${'katalog/'.repeat(20)}plik.js`;
    const contents: Record<string, string> = {
      'index.js': 'hello',
      [long]: 'deep',
      'empty.txt': '',
      'big.bin': 'x'.repeat(70_000),
    };
    const root = await project(contents);
    const entries = Object.entries(contents).map(([path, content]) => ({
      path,
      size: content.length,
      exec: false,
    }));
    const tar = gunzipSync(await buffer(tarGz(root, entries)));

    const seen: Record<string, string> = {};
    // Feed it in awkward chunk sizes to exercise the buffering.
    async function* chunks() {
      for (let offset = 0; offset < tar.length; offset += 333)
        yield tar.subarray(offset, offset + 333);
    }
    await readTar(chunks(), async (file, body) => {
      const parts: Buffer[] = [];
      for await (const chunk of body) parts.push(chunk);
      seen[file.path] = Buffer.concat(parts).toString();
    });
    expect(seen).toEqual(contents);
  });

  it('skips bodies the callback does not read and refuses damaged archives', async () => {
    const root = await project({ 'a.js': 'aaa', 'b.js': 'bbb' });
    const tar = gunzipSync(
      await buffer(
        tarGz(root, [
          { path: 'a.js', size: 3, exec: false },
          { path: 'b.js', size: 3, exec: false },
        ]),
      ),
    );
    const names: string[] = [];
    await readTar(Readable.from([tar]), async (file) => {
      names.push(file.path);
    });
    expect(names).toEqual(['a.js', 'b.js']);

    const broken = Buffer.from(tar);
    broken[10] = broken[10]! ^ 0xff;
    await expect(readTar(Readable.from([broken]), async () => undefined)).rejects.toThrow(
      /uszkodzone/,
    );
    await expect(
      readTar(Readable.from([tar.subarray(0, 700)]), async () => undefined),
    ).rejects.toThrow(/ucięte/);
  });
});

describe('pull and clean plans', () => {
  it('pulls new and different files, skips bot data and ignored files unless --all', async () => {
    const root = await project({
      'index.js': 'local',
      'same.js': 'same',
      'only-here.js': 'x',
      '.gitignore': '.env\n',
      'package.json': '{}',
    });
    const scan = await scanProject(root, { server: 'x' });
    const remote = [
      { path: 'index.js', size: 6, sha256: sha('server') },
      { path: 'same.js', size: 4, sha256: sha('same') },
      { path: 'src/new.js', size: 3, sha256: sha('new') },
      { path: 'data/db.json', size: 2, sha256: sha('{}') },
      { path: '.env', size: 5, sha256: sha('TOKEN') },
      { path: 'bad:name.txt', size: 1, sha256: sha('b') },
    ];
    const plan = planPull(scan, remote, false);
    expect(plan.created.map((file) => file.path)).toEqual(
      process.platform === 'win32' ? ['src/new.js'] : ['src/new.js', 'bad:name.txt'],
    );
    expect(plan.changed.map((file) => file.path)).toEqual(['index.js']);
    expect(plan.unchanged).toBe(1);
    expect(plan.skipped).toEqual(['data/db.json', '.env']);
    expect(plan.localOnly).toBe(3); // only-here.js, .gitignore, package.json

    const all = planPull(scan, remote, true);
    expect(all.created.map((file) => file.path)).toEqual(
      expect.arrayContaining(['data/db.json', '.env']),
    );
  });

  it('refuses paths that cannot be stored safely', () => {
    expect(storablePath('src/index.js', 'linux')).toBe(true);
    expect(storablePath('hypergrid.json', 'linux')).toBe(false);
    expect(storablePath('a/../b', 'linux')).toBe(false);
    expect(storablePath('a:b.txt', 'linux')).toBe(true);
    expect(storablePath('a:b.txt', 'win32')).toBe(false);
    expect(storablePath('logs/con.txt', 'win32')).toBe(false);
    expect(storablePath('name.', 'win32')).toBe(false);
  });

  it('--clean resends everything and deletes the rest except keep and .env', async () => {
    const root = await project({ 'index.js': 'same', 'package.json': '{}', 'data/db.json': 'l' });
    const scan = await scanProject(root, { server: 'x' });
    const plan = planClean(scan, [
      { path: 'index.js', size: 4, sha256: sha('same') },
      { path: 'old.js', size: 1, sha256: sha('o') },
      { path: 'data/db.json', size: 1, sha256: sha('s') },
      { path: 'bot.log', size: 1, sha256: sha('l') },
      { path: '.env', size: 1, sha256: sha('e') },
      { path: '.env.production', size: 1, sha256: sha('e') },
      { path: 'config.yml', size: 1, sha256: sha('c') },
    ]);
    expect(plan.changed.map((file) => file.path)).toEqual(['index.js']);
    expect(plan.created.map((file) => file.path)).toEqual(['package.json']);
    expect(plan.deleted).toEqual(['config.yml', 'old.js']);
    expect(plan.kept).toEqual(['.env', '.env.production', 'bot.log', 'data/db.json']);
  });
});

describe('Polish plurals', () => {
  it('picks the right form', () => {
    expect([1, 2, 5, 12, 22, 25].map(files)).toEqual([
      '1 plik',
      '2 pliki',
      '5 plików',
      '12 plików',
      '22 pliki',
      '25 plików',
    ]);
    expect(plural(3, 'wysłanie', 'wysłania', 'wysłań')).toBe('3 wysłania');
  });
});
