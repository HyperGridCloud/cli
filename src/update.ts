import { createHash, createPublicKey, verify } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { chmod, rename, rm, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { CliError, EXIT, USER_AGENT } from './api.js';
import { readConfig, writeConfig } from './config.js';
import { RELEASE_PUBLIC_KEY } from './release-key.js';
import { bytes, c, info, interactive, json, ok, spinner, warn } from './ui.js';
import { olderThan, VERSION } from './version.js';
import type { Options } from './options.js';

/**
 * `hg update` and the daily "new version" notice.
 *
 * `latest.json` is `{ payload, signature }`: `payload` is base64 JSON with the
 * version and one file per platform (URL, SHA-256, size); `signature` is its
 * Ed25519 signature by the release key, which never leaves the release
 * machine. The CLI ships the public key, so a tampered download server can
 * neither offer a fake version nor swap a file.
 */

export const DEFAULT_UPDATE_URL = 'https://get.hypergrid.pl/cli/latest.json';
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

export interface ReleaseFile {
  url: string;
  sha256: string;
  size: number;
}

export interface Release {
  version: string;
  date: string;
  notes: string[];
  files: Record<string, ReleaseFile>;
}

export const updateUrl = () => process.env.HG_UPDATE_URL ?? DEFAULT_UPDATE_URL;

/** `windows-x64`, `linux-arm64`, `darwin-arm64`, … */
export function target(platform = process.platform, arch = process.arch): string {
  const os = platform === 'win32' ? 'windows' : platform;
  return `${os}-${arch}`;
}

/** Checks the signature and shape; throws on anything unexpected. */
export function verifyRelease(document: unknown, publicKey = RELEASE_PUBLIC_KEY): Release {
  const doc = document as { payload?: unknown; signature?: unknown };
  if (typeof doc?.payload !== 'string' || typeof doc.signature !== 'string') {
    throw new Error('zły format latest.json');
  }
  const payload = Buffer.from(doc.payload, 'base64');
  const key = createPublicKey({
    key: Buffer.from(publicKey, 'base64'),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, payload, key, Buffer.from(doc.signature, 'base64'))) {
    throw new Error('podpis wydania się nie zgadza');
  }
  const release = JSON.parse(payload.toString('utf8')) as Release;
  if (!/^\d+\.\d+\.\d+$/.test(release.version) || typeof release.files !== 'object') {
    throw new Error('zły format wydania');
  }
  for (const file of Object.values(release.files)) {
    if (!/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isInteger(file.size)) {
      throw new Error('zły format wydania');
    }
  }
  return release;
}

export async function fetchRelease(timeoutMs = 15_000): Promise<Release> {
  const url = updateUrl();
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new CliError(`Brak połączenia z ${new URL(url).host}. Sprawdź internet.`);
  }
  if (!response.ok)
    throw new CliError(`Serwer aktualizacji odpowiedział błędem ${response.status}.`);
  try {
    return verifyRelease(await response.json());
  } catch (error) {
    throw new CliError(
      `Odrzucam aktualizację: ${(error as Error).message}. Nic nie zmieniłem; zgłoś to nam.`,
    );
  }
}

/** True when running as the single-file binary, not through Node (npm, repository). */
export async function isBinary(): Promise<boolean> {
  try {
    const sea = (await import('node:sea')) as { isSea?: () => boolean };
    return sea.isSea?.() ?? false;
  } catch {
    return false;
  }
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: 20_000, env: { ...process.env, HG_NO_UPDATE_CHECK: '1' } },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
    );
  });
}

/** Removes the previous binary left behind by an update on Windows. */
export async function cleanupOldBinary() {
  if (process.platform !== 'win32' || !(await isBinary())) return;
  await rm(`${process.execPath}.old`, { force: true }).catch(() => undefined);
}

async function download(file: ReleaseFile, destination: string) {
  const url = new URL(file.url, updateUrl()).toString();
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(30 * 60 * 1000),
  });
  if (!response.ok || !response.body) {
    throw new CliError(`Nie udało się pobrać aktualizacji (${response.status}).`);
  }
  const hash = createHash('sha256');
  let size = 0;
  const spin = spinner('Pobieram…');
  try {
    await pipeline(
      Readable.fromWeb(response.body as WebReadableStream),
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > file.size)
            throw new CliError('Pobrany plik jest większy, niż zapowiada wydanie.');
          hash.update(chunk);
          spin.update(`Pobieram… ${bytes(size)} z ${bytes(file.size)}`);
          yield chunk;
        }
      },
      // Files are served gzipped; the checksum covers the download itself.
      createGunzip(),
      createWriteStream(destination, { mode: 0o755 }),
    );
  } finally {
    spin.stop();
  }
  if (size !== file.size || hash.digest('hex') !== file.sha256) {
    throw new CliError('Suma kontrolna pobranego pliku się nie zgadza. Nic nie zmieniłem.');
  }
}

/** Puts `fresh` where `current` is. Windows cannot overwrite a running exe, but can rename it. */
async function swap(fresh: string, current: string) {
  if (process.platform !== 'win32') {
    await rename(fresh, current);
    return;
  }
  const old = `${current}.old`;
  await rm(old, { force: true });
  await rename(current, old);
  try {
    await rename(fresh, current);
  } catch (error) {
    await rename(old, current);
    throw error;
  }
}

export async function update(options: Options) {
  const spin = spinner('Sprawdzam najnowszą wersję…');
  let release: Release;
  try {
    release = await fetchRelease();
  } finally {
    spin.stop();
  }
  await rememberCheck(release.version);

  const newer = olderThan(VERSION, release.version);
  if (options.json && (options.dryRun || !newer)) {
    return json({ current: VERSION, latest: release.version, updateAvailable: newer });
  }
  if (!newer) {
    ok(`Masz najnowszą wersję (${VERSION}).`);
    return;
  }
  info(`Dostępna wersja ${c.bold(release.version)} (masz ${VERSION}).`);
  for (const note of release.notes.slice(0, 10)) info(c.dim(`  • ${note}`));
  if (options.dryRun) return;

  if (!(await isBinary())) {
    info('To CLI działa przez Node.js (npm albo repozytorium). Zaktualizuj je tak samo:');
    info(`  ${c.cyan('npm i -g @hypergridcloud/cli@latest')}`);
    return;
  }
  const file = release.files[target()];
  if (!file) {
    throw new CliError(`Wydanie ${release.version} nie ma pliku dla ${target()}.`, EXIT.error);
  }

  const current = process.execPath;
  const fresh = `${current}.download`;
  try {
    await download(file, fresh);
    await chmod(fresh, 0o755).catch(() => undefined);
    // The new file must start and report the promised version before it replaces this one.
    const reported = await run(fresh, ['--version']).catch(() => '');
    if (reported !== release.version) {
      throw new CliError('Nowa wersja nie uruchomiła się poprawnie. Nic nie zmieniłem.');
    }
    await swap(fresh, current);
  } catch (error) {
    await rm(fresh, { force: true }).catch(() => undefined);
    if (error instanceof CliError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code?.startsWith('Z_')) {
      throw new CliError('Pobrany plik jest uszkodzony (suma kontrolna). Nic nie zmieniłem.');
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new CliError(
        `Brak uprawnień do zapisu ${current}. Zainstaluj ponownie skryptem albo uruchom z uprawnieniami właściciela.`,
        EXIT.forbidden,
      );
    }
    throw new CliError(`Aktualizacja przerwana: ${(error as Error).message}. Nic nie zmieniłem.`);
  }
  const size = (await stat(current).catch(() => null))?.size;
  if (options.json) return json({ current: release.version, previous: VERSION, size });
  ok(`Zaktualizowano do ${release.version}.`);
}

async function rememberCheck(latest: string) {
  const config = await readConfig();
  await writeConfig({ ...config, update: { checkedAt: Date.now(), latest } }).catch(
    () => undefined,
  );
}

/** Whether to look for a new version after this command at all. */
async function checksAllowed(options: Options, command: string) {
  if (options.json || !interactive() || command === 'update') return false;
  if (process.env.CI || process.env.HG_NO_UPDATE_CHECK) return false;
  const config = await readConfig();
  return config.autoUpdate !== 'off';
}

/**
 * Starts the daily check in the background; the returned function prints the
 * notice (waiting at most a moment) once the command is done.
 */
export async function startUpdateNotice(options: Options, command: string) {
  if (!(await checksAllowed(options, command))) return async () => undefined;
  const config = await readConfig();
  const known = config.update;
  const pending =
    !known || Date.now() - known.checkedAt > CHECK_EVERY_MS
      ? fetchRelease(4_000)
          .then(async (release) => {
            await rememberCheck(release.version);
            return release.version;
          })
          .catch(() => null)
      : Promise.resolve(known.latest);

  return async () => {
    const latest = await Promise.race([
      pending,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_500).unref()),
    ]);
    if (latest && olderThan(VERSION, latest)) {
      warn(`Dostępna wersja ${latest} (masz ${VERSION}). Wpisz ${c.cyan('hg update')}.`);
    }
  };
}
