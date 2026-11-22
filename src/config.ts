import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * `~/.hypergrid/config.json` holds settings; `~/.hypergrid/credentials.json`
 * holds the token, readable only by the owner on Linux and macOS (on Windows
 * the user profile is already private). The token is never printed: output
 * shows `hgp_abc123…` at most.
 *
 * `HG_TOKEN` and `HG_API_URL` override both, for CI and scripts.
 */

export const DEFAULT_API_URL = 'https://api.hypergrid.pl';

export interface Config {
  apiUrl?: string;
  /** Panel address, sent as the console's Origin and used by `hg open`. */
  panelUrl?: string;
  /** `off` stops the daily "new version" notice (default: notify). */
  autoUpdate?: 'notify' | 'off';
  /** The last update check. */
  update?: { checkedAt: number; latest: string };
}

export interface Credentials {
  token: string;
  tokenId?: string;
  apiUrl: string;
  user?: { id: string; displayName: string; email: string };
}

export function configDir(): string {
  return process.env.HG_CONFIG_DIR ?? join(homedir(), '.hypergrid');
}

async function readJson<T>(name: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(join(configDir(), name), 'utf8')) as T;
  } catch {
    return null;
  }
}

async function writeJson(name: string, value: unknown, secret = false) {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  const path = join(configDir(), name);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: secret ? 0o600 : 0o644 });
  if (secret) await chmod(path, 0o600).catch(() => undefined);
}

export const readConfig = async () => (await readJson<Config>('config.json')) ?? {};
export const writeConfig = (config: Config) => writeJson('config.json', config);

export async function readCredentials(): Promise<Credentials | null> {
  if (process.env.HG_TOKEN) {
    return { token: process.env.HG_TOKEN, apiUrl: await apiUrl() };
  }
  return readJson<Credentials>('credentials.json');
}

export const writeCredentials = (credentials: Credentials) =>
  writeJson('credentials.json', credentials, true);

export async function clearCredentials() {
  await rm(join(configDir(), 'credentials.json'), { force: true });
}

export async function apiUrl(flag?: string): Promise<string> {
  const value =
    flag ??
    process.env.HG_API_URL ??
    (await readJson<Credentials>('credentials.json'))?.apiUrl ??
    (await readConfig()).apiUrl ??
    DEFAULT_API_URL;
  return value.replace(/\/+$/, '');
}

export function maskToken(token: string): string {
  return token.length > 10 ? `${token.slice(0, 10)}…` : '…';
}

/** `hypergrid.json` in the current folder (created by `hg link`). */
export async function projectServer(): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(process.cwd(), 'hypergrid.json'), 'utf8')) as {
      server?: unknown;
    };
    return typeof raw.server === 'string' ? raw.server : undefined;
  } catch {
    return undefined;
  }
}
