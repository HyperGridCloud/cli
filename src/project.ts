import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { CliError, EXIT } from './api.js';
import { Matcher } from './ignore.js';

/** `hypergrid.json`, the link between a folder and a server. */
export interface ProjectConfig {
  $schema?: string;
  server: string;
  root?: string;
  restartAfterDeploy?: boolean;
  useGitignore?: boolean;
  ignore?: string[];
  keep?: string[];
}

export const CONFIG_FILE = 'hypergrid.json';

/** Never uploaded: dependencies are installed on the server, the rest is clutter. */
export const DEFAULT_SKIP_DIRS = [
  'node_modules',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  '.npm',
  '.idea',
  '.vscode',
  '.hypergrid',
];
const DEFAULT_IGNORE = ['.DS_Store', 'Thumbs.db', '*.pyc', 'hypergrid.json', '.hgignore'];

/** Data the bot writes on the server: never overwritten or deleted by a deploy. */
export const DEFAULT_KEEP = ['data/**', '*.db', '*.sqlite', '*.sqlite3', 'logs/**', '*.log'];

const PROJECT_MARKERS = [
  'package.json',
  'requirements.txt',
  'pyproject.toml',
  'Pipfile',
  'main.py',
  'bot.py',
  'index.js',
  'index.html',
];

export interface LocalFile {
  path: string;
  size: number;
  sha256: string;
  exec: boolean;
}

export interface Scan {
  files: LocalFile[];
  /** Paths left out by ignore rules (for `--dry-run`). */
  ignored: string[];
  links: string[];
  ignore: Matcher;
  keep: Matcher;
}

export async function readProject(dir = process.cwd()): Promise<ProjectConfig | null> {
  try {
    const raw = JSON.parse(await readFile(join(dir, CONFIG_FILE), 'utf8')) as ProjectConfig;
    if (typeof raw.server !== 'string') return null;
    return raw;
  } catch {
    return null;
  }
}

export async function writeProject(config: ProjectConfig, dir = process.cwd()) {
  await writeFile(join(dir, CONFIG_FILE), `${JSON.stringify(config, null, 2)}\n`);
}

async function lines(path: string): Promise<string[]> {
  try {
    return (await readFile(path, 'utf8')).split('\n');
  } catch {
    return [];
  }
}

/** Refuses folders that do not look like a project (home folder, empty folder). */
export async function assertProjectFolder(root: string) {
  if (resolve(root) === resolve(homedir())) {
    throw new CliError(
      'To jest Twój folder domowy, nie projekt. Przejdź do folderu bota.',
      EXIT.usage,
    );
  }
  const entries = await readdir(root).catch(() => [] as string[]);
  const hasMarker = entries.some(
    (name) => PROJECT_MARKERS.includes(name) || /\.(js|ts|mjs|cjs|py)$/.test(name),
  );
  if (!hasMarker) {
    throw new CliError(
      'Ten folder nie wygląda na projekt (brak package.json, requirements.txt, plików .js ani .py).',
      EXIT.usage,
    );
  }
}

interface CacheEntry {
  size: number;
  mtimeMs: number;
  sha256: string;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Walks the project, applies the ignore rules and hashes every file. Hashes
 * are cached in `.hypergrid/cache.json` by size and modification time.
 */
export async function scanProject(root: string, config: ProjectConfig | null): Promise<Scan> {
  const ignoreLines = [
    ...DEFAULT_IGNORE,
    ...(config?.useGitignore === false ? [] : await lines(join(root, '.gitignore'))),
    ...(await lines(join(root, '.hgignore'))),
    ...(config?.ignore ?? []),
  ];
  const ignore = new Matcher(ignoreLines);
  const keep = new Matcher([...DEFAULT_KEEP, ...(config?.keep ?? [])]);

  const cachePath = join(root, '.hypergrid', 'cache.json');
  let cache: Record<string, CacheEntry> = {};
  try {
    cache = JSON.parse(await readFile(cachePath, 'utf8')) as Record<string, CacheEntry>;
  } catch {
    /* First run. */
  }
  const nextCache: Record<string, CacheEntry> = {};

  const files: LocalFile[] = [];
  const ignored: string[] = [];
  const links: string[] = [];

  const walk = async (relative: string) => {
    const entries = await readdir(join(root, relative), { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        links.push(path);
        continue;
      }
      if (entry.isDirectory()) {
        if (DEFAULT_SKIP_DIRS.includes(entry.name)) continue;
        if (ignore.matches(path, true)) {
          ignored.push(`${path}/`);
          continue;
        }
        await walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      if (ignore.matches(path)) {
        ignored.push(path);
        continue;
      }
      const full = join(root, path);
      const stat = await lstat(full);
      const cached = cache[path];
      const sha256 =
        cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs
          ? cached.sha256
          : await hashFile(full);
      nextCache[path] = { size: stat.size, mtimeMs: stat.mtimeMs, sha256 };
      files.push({
        path,
        size: stat.size,
        sha256,
        exec: process.platform !== 'win32' && (stat.mode & 0o111) !== 0,
      });
    }
  };
  await walk('');

  try {
    await mkdir(join(root, '.hypergrid'), { recursive: true });
    await writeFile(cachePath, JSON.stringify(nextCache));
  } catch {
    /* A read-only folder only loses the cache. */
  }

  return { files, ignored, links, ignore, keep };
}

export interface RemoteFile {
  path: string;
  size: number;
  sha256: string;
}

export interface DeployPlan {
  created: LocalFile[];
  changed: LocalFile[];
  deleted: string[];
  unchanged: number;
  /** Local files left alone because they match `keep`. */
  kept: string[];
  bytes: number;
}

/**
 * Upload what is new or different; delete what the server has and the folder
 * does not, except files that match `keep` or the ignore rules (the bot's
 * own data, `.env` kept out of Git, logs).
 */
export function planDeploy(scan: Scan, remote: RemoteFile[]): DeployPlan {
  const server = new Map(remote.map((file) => [file.path, file]));
  const local = new Set(scan.files.map((file) => file.path));
  const plan: DeployPlan = {
    created: [],
    changed: [],
    deleted: [],
    unchanged: 0,
    kept: [],
    bytes: 0,
  };
  for (const file of scan.files) {
    const existing = server.get(file.path);
    if (scan.keep.matches(file.path) && existing) {
      plan.kept.push(file.path);
      continue;
    }
    if (!existing) plan.created.push(file);
    else if (existing.sha256 !== file.sha256) plan.changed.push(file);
    else {
      plan.unchanged += 1;
      continue;
    }
    plan.bytes += file.size;
  }
  for (const file of remote) {
    if (local.has(file.path)) continue;
    if (scan.keep.matches(file.path) || scan.ignore.matches(file.path)) continue;
    plan.deleted.push(file.path);
  }
  plan.deleted.sort();
  return plan;
}

const SECRET_LOOKING = [/\.pem$/, /(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/, /(^|\/)\.npmrc$/];

export function secretLooking(files: LocalFile[]): string[] {
  return files
    .map((file) => file.path)
    .filter((path) => SECRET_LOOKING.some((re) => re.test(path)));
}

/** `.env` files stay on the server even with `--clean`: losing them stops the bot. */
const CLEAN_ALWAYS_KEEP = new Matcher(['.env', '.env.*']);

/**
 * `hg deploy --clean`: send every file again and delete everything else on the
 * server, except `keep` paths and `.env`.
 */
export function planClean(scan: Scan, remote: RemoteFile[]): DeployPlan {
  const server = new Map(remote.map((file) => [file.path, file]));
  const local = new Set(scan.files.map((file) => file.path));
  const plan: DeployPlan = {
    created: [],
    changed: [],
    deleted: [],
    unchanged: 0,
    kept: [],
    bytes: 0,
  };
  for (const file of scan.files) {
    const existing = server.get(file.path);
    if (scan.keep.matches(file.path) && existing) {
      plan.kept.push(file.path);
      continue;
    }
    (existing ? plan.changed : plan.created).push(file);
    plan.bytes += file.size;
  }
  for (const file of remote) {
    if (local.has(file.path)) continue;
    if (scan.keep.matches(file.path) || CLEAN_ALWAYS_KEEP.matches(file.path)) {
      plan.kept.push(file.path);
      continue;
    }
    plan.deleted.push(file.path);
  }
  plan.deleted.sort();
  plan.kept.sort();
  return plan;
}

export interface PullPlan {
  /** On the server, missing here. */
  created: RemoteFile[];
  /** Different here and on the server: pulling overwrites the local copy. */
  changed: RemoteFile[];
  unchanged: number;
  /** Bot data, logs and ignored files (`.env`): only with `--all`. */
  skipped: string[];
  /** Names this system cannot store (Windows). */
  invalid: string[];
  localOnly: number;
  bytes: number;
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** Whether a server path can be written under the project on this system. */
export function storablePath(path: string, platform = process.platform): boolean {
  if (path === CONFIG_FILE || path.startsWith('.hypergrid/')) return false;
  const segments = path.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return false;
  if (platform !== 'win32') return !path.includes('\0');
  return segments.every(
    // eslint-disable-next-line no-control-regex
    (segment) =>
      !/[<>:"\|?*\u0000-\u001f]/.test(segment) &&
      !/[. ]$/.test(segment) &&
      !WINDOWS_RESERVED.test(segment),
  );
}

export function planPull(scan: Scan, remote: RemoteFile[], all: boolean): PullPlan {
  const local = new Map(scan.files.map((file) => [file.path, file]));
  const plan: PullPlan = {
    created: [],
    changed: [],
    unchanged: 0,
    skipped: [],
    invalid: [],
    localOnly: 0,
    bytes: 0,
  };
  const remotePaths = new Set(remote.map((file) => file.path));
  for (const file of remote) {
    if (!storablePath(file.path)) {
      plan.invalid.push(file.path);
      continue;
    }
    const mine = local.get(file.path);
    if (mine && mine.sha256 === file.sha256) {
      plan.unchanged += 1;
      continue;
    }
    if (!all && (scan.keep.matches(file.path) || scan.ignore.matches(file.path))) {
      plan.skipped.push(file.path);
      continue;
    }
    (mine ? plan.changed : plan.created).push(file);
    plan.bytes += file.size;
  }
  for (const path of local.keys()) if (!remotePaths.has(path)) plan.localOnly += 1;
  return plan;
}
