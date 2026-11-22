import { describe, expect, it } from 'vitest';
import { serverPath } from '../src/commands/files.js';
import { run } from '../src/main.js';

describe('server paths', () => {
  it('normalises paths to the server root', () => {
    expect(serverPath(undefined)).toBe('/');
    expect(serverPath('')).toBe('/');
    expect(serverPath('src/index.js')).toBe('/src/index.js');
    expect(serverPath('/src//index.js')).toBe('/src/index.js');
    expect(serverPath('data/')).toBe('/data');
    expect(serverPath('src\\cmd\\ping.js')).toBe('/src/cmd/ping.js');
    expect(serverPath('./a/./b')).toBe('/a/b');
  });

  it('keeps paths inside the server', () => {
    // `..` above the root collapses to the root, like on the server itself.
    expect(serverPath('../../etc/passwd')).toBe('/etc/passwd');
    expect(serverPath('a/../../b')).toBe('/b');
  });
});

describe('subcommand usage', () => {
  it('rejects unknown subcommands before asking the API', async () => {
    process.env.HG_TOKEN = 'hgp_test';
    process.env.HG_API_URL = 'http://127.0.0.1:9';
    // The API address points nowhere: a usage error must come first (exit 2).
    expect(await run(['files', 'nope'])).toBe(2);
    expect(await run(['backup', 'nope'])).toBe(2);
    delete process.env.HG_TOKEN;
    delete process.env.HG_API_URL;
  });
});
