#!/usr/bin/env node
// Builds the single-file `hg` for THIS machine's system and architecture
// (Node single executable application). Run it once per target on a native
// machine or CI runner: windows-x64, linux-x64, linux-arm64, darwin-x64,
// darwin-arm64. The result is release/hg-<target>[.exe].
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { inject } from 'postject';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const os = process.platform === 'win32' ? 'windows' : process.platform;
const target = `${os}-${process.arch}`;
const out = resolve('release', `hg-${target}${process.platform === 'win32' ? '.exe' : ''}`);

mkdirSync('build', { recursive: true });
mkdirSync('release', { recursive: true });

// 1. One CommonJS file: the SEA entry point cannot be an ES module on Node 22/24.
await build({
  entryPoints: ['src/bin.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: 'build/hg.cjs',
  logLevel: 'warning',
});

// 2. The blob Node embeds; no snapshot or code cache, so it does not depend on the build machine.
writeFileSync(
  'build/sea-config.json',
  JSON.stringify({
    main: 'build/hg.cjs',
    output: 'build/sea-prep.blob',
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  }),
);
execFileSync(process.execPath, ['--experimental-sea-config', 'build/sea-config.json'], {
  stdio: 'inherit',
});

// 3. A copy of this Node with the blob injected.
rmSync(out, { force: true });
copyFileSync(process.execPath, out);
if (process.platform === 'darwin') execFileSync('codesign', ['--remove-signature', out]);
await inject(out, 'NODE_SEA_BLOB', readFileSync('build/sea-prep.blob'), {
  sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ...(process.platform === 'darwin' ? { machoSegmentName: 'NODE_SEA' } : {}),
});
// macOS refuses unsigned arm64 binaries; an ad-hoc signature is enough to run.
if (process.platform === 'darwin') execFileSync('codesign', ['--sign', '-', out]);

// 4. It must start and report the right version.
const reported = execFileSync(out, ['--version'], {
  encoding: 'utf8',
  env: { ...process.env, HG_NO_UPDATE_CHECK: '1' },
}).trim();
if (reported !== pkg.version) {
  console.error(`Zbudowany plik zgłasza wersję ${reported}, a package.json ${pkg.version}.`);
  process.exit(1);
}
console.log(`${out} (${pkg.version}, ${target}, Node ${process.version})`);
