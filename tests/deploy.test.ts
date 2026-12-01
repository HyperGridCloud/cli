import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { Matcher } from '../src/ignore.js';
import { assertProjectFolder, planDeploy, scanProject, secretLooking } from '../src/project.js';
import { tarGz } from '../src/tar.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function project(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'hg-project-'));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

describe('ignore rules', () => {
  const matcher = new Matcher([
    '# comment',
    '*.log',
    'dist/',
    '/secret.txt',
    'build/**/*.map',
    '!keep.log',
    'cache?',
  ]);

  it('matches like .gitignore', () => {
    expect(matcher.matches('error.log')).toBe(true);
    expect(matcher.matches('logs/deep/error.log')).toBe(true);
    expect(matcher.matches('keep.log')).toBe(false);
    expect(matcher.matches('dist', true)).toBe(true);
    expect(matcher.matches('dist/index.js')).toBe(true);
    expect(matcher.matches('src/dist.js')).toBe(false);
    expect(matcher.matches('secret.txt')).toBe(true);
    expect(matcher.matches('nested/secret.txt')).toBe(false);
    expect(matcher.matches('build/a/b/app.js.map')).toBe(true);
    expect(matcher.matches('cache1')).toBe(true);
    expect(matcher.matches('index.js')).toBe(false);
  });
});

describe('scan and plan', () => {
  it('skips dependencies and ignored files, protects keep and ignored files from deletion', async () => {
    const root = await project({
      'package.json': '{}',
      'index.js': 'new',
      'src/ping.js': 'pong',
      '.gitignore': '.env.local\n*.tmp\n',
      '.env.local': 'secret',
      'notes.tmp': 'x',
      'node_modules/discord.js/index.js': 'dep',
      'data/db.json': 'local',
    });
    const scan = await scanProject(root, { server: 'x', keep: ['config/*.yml'] });
    const paths = scan.files.map((file) => file.path);
    expect(paths).toEqual([
      '.gitignore',
      'data/db.json',
      'index.js',
      'package.json',
      'src/ping.js',
    ]);
    expect(scan.ignored).toEqual(expect.arrayContaining(['.env.local', 'notes.tmp']));

    const plan = planDeploy(scan, [
      { path: 'index.js', size: 3, sha256: sha('old') },
      { path: 'package.json', size: 2, sha256: sha('{}') },
      { path: 'old.js', size: 1, sha256: sha('x') },
      { path: 'data/db.json', size: 6, sha256: sha('server') },
      { path: 'bot.log', size: 1, sha256: sha('l') },
      { path: '.env.local', size: 1, sha256: sha('e') },
      { path: 'config/app.yml', size: 1, sha256: sha('c') },
    ]);
    expect(plan.changed.map((file) => file.path)).toEqual(['index.js']);
    expect(plan.created.map((file) => file.path)).toEqual(['.gitignore', 'src/ping.js']);
    expect(plan.unchanged).toBe(1);
    // The bot's data, logs, ignored files and `keep` paths are never deleted or overwritten.
    expect(plan.deleted).toEqual(['old.js']);
    expect(plan.kept).toEqual(['data/db.json']);

    // A second scan uses the cache and gives the same hashes.
    const again = await scanProject(root, { server: 'x' });
    expect(again.files.map((file) => file.sha256)).toEqual(scan.files.map((file) => file.sha256));
    expect(
      JSON.parse(await readFile(join(root, '.hypergrid', 'cache.json'), 'utf8')),
    ).toHaveProperty('index.js');
  });

  it('refuses folders that are not projects', async () => {
    const empty = await project({ 'readme.txt': 'hi' });
    await expect(assertProjectFolder(empty)).rejects.toThrow(/nie wygląda na projekt/);
    const bot = await project({ 'bot.py': 'print()' });
    await expect(assertProjectFolder(bot)).resolves.toBeUndefined();
  });

  it('flags files that look like keys', () => {
    const files = ['id_rsa', 'certs/server.pem', '.npmrc', 'index.js'].map((path) => ({
      path,
      size: 1,
      sha256: '',
      exec: false,
    }));
    expect(secretLooking(files)).toEqual(['id_rsa', 'certs/server.pem', '.npmrc']);
  });
});

describe('tar.gz', () => {
  it('writes an archive that tar reads, including long paths', async () => {
    const long = `${'katalog/'.repeat(20)}plik.js`;
    const root = await project({ 'index.js': 'hello', [long]: 'deep', 'empty.txt': '' });
    const entries = ['index.js', long, 'empty.txt'].map((path) => ({
      path,
      size: path === 'index.js' ? 5 : path === long ? 4 : 0,
      exec: false,
    }));
    let counted = 0;
    const gz = await buffer(tarGz(root, entries, (n) => (counted += n)));
    expect(counted).toBe(9);
    const tar = gunzipSync(gz);
    expect(tar.length % 512).toBe(0);

    const out = await mkdtemp(join(tmpdir(), 'hg-untar-'));
    const file = join(out, 'a.tar.gz');
    await writeFile(file, gz);
    let listing: string;
    try {
      listing = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' });
    } catch {
      return; // No `tar` on this machine; the size checks above still ran.
    }
    expect(listing.split(/\r?\n/).filter(Boolean).sort()).toEqual(
      ['empty.txt', 'index.js', long].sort(),
    );
  });

  it('fails when a file changes after the scan', async () => {
    const root = await project({ 'index.js': 'hello world' });
    await expect(buffer(tarGz(root, [{ path: 'index.js', size: 5, exec: false }]))).rejects.toThrow(
      /zmienił się/,
    );
  });
});
