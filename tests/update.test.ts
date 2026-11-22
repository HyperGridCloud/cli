import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RELEASE_PUBLIC_KEY } from '../src/release-key.js';
import { target, verifyRelease } from '../src/update.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const testKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

function signed(release: unknown, key = privateKey) {
  const payload = Buffer.from(JSON.stringify(release));
  return {
    payload: payload.toString('base64'),
    signature: sign(null, payload, key).toString('base64'),
  };
}

const release = {
  version: '0.4.1',
  date: '2026-11-22T00:00:00Z',
  notes: ['Poprawki'],
  files: { 'linux-x64': { url: 'v0.4.1/hg-linux-x64.gz', sha256: 'a'.repeat(64), size: 10 } },
};

describe('release signature', () => {
  it('accepts a release signed with the release key', () => {
    expect(verifyRelease(signed(release), testKey)).toEqual(release);
  });

  it('refuses a changed payload, another key and bad shapes', () => {
    const doc = signed(release);
    const tampered = {
      ...doc,
      payload: Buffer.from(JSON.stringify({ ...release, version: '9.9.9' })).toString('base64'),
    };
    expect(() => verifyRelease(tampered, testKey)).toThrow(/podpis/);

    const other = generateKeyPairSync('ed25519').privateKey;
    expect(() => verifyRelease(signed(release, other), testKey)).toThrow(/podpis/);

    expect(() => verifyRelease({ payload: 'x' }, testKey)).toThrow(/format/);
    expect(() =>
      verifyRelease(
        signed({ ...release, files: { 'linux-x64': { url: 'x', sha256: 'short', size: 1 } } }),
        testKey,
      ),
    ).toThrow(/format/);
  });

  it('ships a real public key', () => {
    expect(Buffer.from(RELEASE_PUBLIC_KEY, 'base64').length).toBe(44);
  });
});

describe('targets', () => {
  it('names platforms like the release files', () => {
    expect(target('win32', 'x64')).toBe('windows-x64');
    expect(target('darwin', 'arm64')).toBe('darwin-arm64');
    expect(target('linux', 'arm64')).toBe('linux-arm64');
  });
});
