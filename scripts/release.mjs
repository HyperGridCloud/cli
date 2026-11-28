#!/usr/bin/env node
// Turns the built binaries in release/ into what get.hypergrid.pl/cli serves:
//
//   release/site/                 GitHub Pages site behind get.hypergrid.pl
//     cli.ps1, cli/index.html     the short install addresses /cli.ps1 and /cli
//     cli/latest.json             signed: version, notes, one file per platform
//     cli/SHA256SUMS              "<sha256>  <url>" (for the install scripts)
//     cli/install.sh, install.ps1
//     cli/v0.4.0/SHA256SUMS       for pinned installs (HG_VERSION)
//   release/assets/hg-<target>.gz attached to the GitHub Release cli-v0.4.0
//
//   HG_RELEASE_KEY="$(cat key.pem)" node scripts/release.mjs --notes "Pierwsza wersja" --notes "…"
//   node scripts/release.mjs --key .release/release-key.pem --notes "…"
//
// Signs with the Ed25519 key and checks the signature against src/release-key.ts,
// so a release signed with the wrong key never leaves the machine.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';

const { values } = parseArgs({
  options: {
    key: { type: 'string' },
    notes: { type: 'string', multiple: true, default: [] },
    dir: { type: 'string', default: 'release' },
    'download-base': { type: 'string' },
  },
});

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const version = pkg.version;
const sourceVersion = /VERSION = '([^']+)'/.exec(readFileSync('src/version.ts', 'utf8'))?.[1];
if (sourceVersion !== version) {
  console.error(`src/version.ts (${sourceVersion}) i package.json (${version}) się różnią.`);
  process.exit(1);
}

const keyPem = values.key ? readFileSync(values.key, 'utf8') : process.env.HG_RELEASE_KEY;
if (!keyPem) {
  console.error('Brak klucza: --key <plik.pem> albo HG_RELEASE_KEY.');
  process.exit(1);
}
const privateKey = createPrivateKey(keyPem);
const publicKey = /RELEASE_PUBLIC_KEY = '([^']+)'/.exec(
  readFileSync('src/release-key.ts', 'utf8'),
)?.[1];

const binaries = readdirSync(values.dir).filter((name) =>
  /^hg-[a-z]+-[a-z0-9]+(\.exe)?$/.test(name),
);
if (!binaries.length) {
  console.error(
    `W ${values.dir}/ nie ma plików hg-<system>-<arch>. Najpierw: node scripts/build-binary.mjs`,
  );
  process.exit(1);
}

// Binaries go to GitHub Releases; get.hypergrid.pl (GitHub Pages) serves the
// scripts, latest.json and checksums.
// `--download-base local` keeps the binaries next to the site, for local tests.
const site = join(values.dir, 'site');
const cli = join(site, 'cli');
const assets = join(values.dir, 'assets');
const folder = `v${version}`;
const local = values['download-base'] === 'local';
const base = local
  ? folder
  : (
      values['download-base'] ??
      `https://github.com/HyperGridCloud/cli/releases/download/cli-v${version}`
    ).replace(/\/+$/, '');
rmSync(site, { recursive: true, force: true });
rmSync(assets, { recursive: true, force: true });
mkdirSync(join(cli, folder), { recursive: true });
mkdirSync(assets, { recursive: true });

const sha = (data) => createHash('sha256').update(data).digest('hex');
const files = {};
const sums = [];
for (const name of binaries.sort()) {
  const target = name.replace(/^hg-/, '').replace(/\.exe$/, '');
  const packed = gzipSync(readFileSync(join(values.dir, name)), { level: 9 });
  const file = `${name}.gz`;
  writeFileSync(local ? join(cli, folder, file) : join(assets, file), packed);
  const url = `${base}/${file}`;
  files[target] = { url, sha256: sha(packed), size: packed.length };
  sums.push([sha(packed), url]);
  console.log(`${target}: ${(packed.length / 1024 / 1024).toFixed(1)} MB`);
}

const release = {
  version,
  date: new Date().toISOString(),
  notes: values.notes,
  files,
};
const payload = Buffer.from(JSON.stringify(release), 'utf8');
const signature = sign(null, payload, privateKey);
const key = createPublicKey({
  key: Buffer.from(publicKey ?? '', 'base64'),
  format: 'der',
  type: 'spki',
});
if (!verify(null, payload, key, signature)) {
  console.error('Ten klucz nie pasuje do src/release-key.ts. Wydanie nie zostało utworzone.');
  rmSync(site, { recursive: true, force: true });
  process.exit(1);
}

writeFileSync(
  join(cli, 'latest.json'),
  `${JSON.stringify({ payload: payload.toString('base64'), signature: signature.toString('base64') }, null, 2)}\n`,
);
// "<sha256>  <url>"; a relative url is read against get.hypergrid.pl/cli.
const lines = sums.map(([s, url]) => `${s}  ${url}\n`).join('');
writeFileSync(join(cli, 'SHA256SUMS'), lines);
writeFileSync(join(cli, folder, 'SHA256SUMS'), lines);
// Pinned installs of older versions find the list on the GitHub Release too.
if (!local) writeFileSync(join(assets, 'SHA256SUMS'), lines);
copyFileSync('install/install.sh', join(cli, 'install.sh'));
copyFileSync('install/install.ps1', join(cli, 'install.ps1'));
// GitHub Pages has no rewrites or custom headers, so the short install addresses
// are real files: /cli.ps1 is an ASCII loader for cli/install.ps1 (see the comment
// in install/cli.ps1), and /cli redirects to /cli/, served from cli/index.html.
copyFileSync('install/cli.ps1', join(site, 'cli.ps1'));
copyFileSync('install/install.sh', join(cli, 'index.html'));
writeFileSync(join(site, 'CNAME'), 'get.hypergrid.pl\n');
writeFileSync(join(site, '.nojekyll'), '');
console.log(`Strona: ${site}/ (GitHub Pages, get.hypergrid.pl).`);
if (!local) console.log(`Pliki do GitHub Release cli-v${version}: ${assets}/`);
