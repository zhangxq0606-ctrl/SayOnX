#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const tagIdx = args.indexOf('--tag');
const tagArg = tagIdx >= 0 ? args[tagIdx + 1] : null;
const targetVerArg = args.find((a) => !a.startsWith('--') && a !== tagArg);

function assertSemver(v, label) {
  if (!/^\d+\.\d+\.\d+$/.test(v)) {
    throw new Error(`${label} "${v}" is not valid X.Y.Z semver`);
  }
}

async function readText(rel) {
  return fs.readFile(path.join(rootDir, rel), 'utf8');
}

async function writeText(rel, content) {
  await fs.writeFile(path.join(rootDir, rel), content, 'utf8');
}

async function shortHash(rel) {
  const buf = await fs.readFile(path.join(rootDir, rel));
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

async function getCurrentVersion() {
  const pkg = JSON.parse(await readText('extension/package.json'));
  return pkg.version;
}

async function syncAll(ver) {
  assertSemver(ver, 'Target version');

  const manifest = JSON.parse(await readText('extension/manifest.json'));
  manifest.version = ver;
  await writeText('extension/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);

  const pkg = JSON.parse(await readText('extension/package.json'));
  pkg.version = ver;
  await writeText('extension/package.json', `${JSON.stringify(pkg, null, 2)}\n`);

  const lockPath = 'extension/package-lock.json';
  const lock = JSON.parse(await readText(lockPath));
  lock.version = ver;
  if (lock.packages && lock.packages['']) lock.packages[''].version = ver;
  await writeText(lockPath, `${JSON.stringify(lock, null, 2)}\n`);

  const popup = await readText('extension/src/popup/popup.html');
  await writeText(
    'extension/src/popup/popup.html',
    popup.replace(/<span class="badge">v\d+\.\d+\.\d+<\/span>/, `<span class="badge">v${ver}</span>`),
  );

  const cargo = await readText('native-host/Cargo.toml');
  await writeText(
    'native-host/Cargo.toml',
    cargo.replace(/^version\s*=\s*"\d+\.\d+\.\d+"/m, `version = "${ver}"`),
  );

  // app.js must be rewritten BEFORE hashing it into index.html, otherwise the
  // hash embedded in index.html goes stale and checkAll fails on real bumps.
  const webJs = await readText('website/app.js');
  await writeText(
    'website/app.js',
    webJs.replace(/(version:\s*['"])v?\d+\.\d+\.\d+(['"])/, `$1v${ver}$2`),
  );

  const cssHash = await shortHash('website/styles.css');
  const jsHash = await shortHash('website/app.js');
  const webHtml = await readText('website/index.html');
  const nextHtml = webHtml
    .replace(/v\d+\.\d+\.\d+/g, `v${ver}`)
    .replace(/(\/dl\/v)\d+\.\d+\.\d+\//g, `$1${ver}/`)
    .replace(/styles\.css(?:\?(?:v=[\d.]+|h=[0-9a-f]+))?/g, `styles.css?h=${cssHash}`)
    .replace(/app\.js(?:\?(?:v=[\d.]+|h=[0-9a-f]+))?/g, `app.js?h=${jsHash}`);
  await writeText('website/index.html', nextHtml);

  const readme = await readText('README.md');
  await writeText('README.md', readme.replace(/v\d+\.\d+\.\d+/g, `v${ver}`));

  const readmeEn = await readText('README_EN.md');
  await writeText('README_EN.md', readmeEn.replace(/v\d+\.\d+\.\d+/g, `v${ver}`));

  const installSh = await readText('website/install.sh');
  await writeText(
    'website/install.sh',
    installSh.replace(/(SAYONX_VERSION:-)v?\d+\.\d+\.\d+/g, `$1v${ver}`),
  );

  const installPs1 = await readText('website/install.ps1');
  await writeText(
    'website/install.ps1',
    installPs1.replace(/(else\s*\{\s*')v?\d+\.\d+\.\d+(')/, `$1v${ver}$2`),
  );

  console.log(`Synced SayOnX version to ${ver}`);
}

async function checkAll(expectedTag) {
  const manifest = JSON.parse(await readText('extension/manifest.json'));
  const pkg = JSON.parse(await readText('extension/package.json'));
  const popup = await readText('extension/src/popup/popup.html');
  const cargo = await readText('native-host/Cargo.toml');
  const webHtml = await readText('website/index.html');
  const webJs = await readText('website/app.js');
  const readme = await readText('README.md');
  const readmeEn = await readText('README_EN.md');
  const installSh = await readText('website/install.sh');
  const installPs1 = await readText('website/install.ps1');

  const base = pkg.version;
  assertSemver(base, 'extension/package.json version');

  const checks = [];
  const lock = JSON.parse(await readText('extension/package-lock.json'));
  const lockVer = lock.version;
  checks.push(['extension/package-lock.json', lockVer === base, lockVer]);

  checks.push(['extension/manifest.json', manifest.version === base, manifest.version]);

  const popupMatch = popup.match(/<span class="badge">v(\d+\.\d+\.\d+)<\/span>/);
  checks.push(['extension/src/popup/popup.html', popupMatch?.[1] === base, popupMatch?.[1]]);

  const cargoMatch = cargo.match(/^version\s*=\s*"(\d+\.\d+\.\d+)"/m);
  checks.push(['native-host/Cargo.toml', cargoMatch?.[1] === base, cargoMatch?.[1]]);

  const jsMatch = webJs.match(/version:\s*['"]v?(\d+\.\d+\.\d+)['"]/);
  checks.push(['website/app.js RELEASE.version', jsMatch?.[1] === base, jsMatch?.[1]]);

  const cssHash = await shortHash('website/styles.css');
  const jsHash = await shortHash('website/app.js');
  const escaped = base.replace(/\./g, '\\.');
  const staleHtmlRegex = new RegExp(`v(?!${escaped})\\d+\\.\\d+\\.\\d+`);
  const htmlHasAll =
    webHtml.includes(`v${base}`) &&
    webHtml.includes(`styles.css?h=${cssHash}`) &&
    webHtml.includes(`app.js?h=${jsHash}`) &&
    !staleHtmlRegex.test(webHtml);
  checks.push(['website/index.html', htmlHasAll, htmlHasAll ? `${base} (${cssHash}/${jsHash})` : 'stale version or asset hash']);

  const readmeMatch = readme.match(/v(\d+\.\d+\.\d+)/);
  checks.push(['README.md', readmeMatch?.[1] === base, readmeMatch?.[1]]);

  const readmeEnMatch = readmeEn.match(/v(\d+\.\d+\.\d+)/);
  checks.push(['README_EN.md', readmeEnMatch?.[1] === base, readmeEnMatch?.[1]]);

  const shMatch = installSh.match(/SAYONX_VERSION:-v(\d+\.\d+\.\d+)/);
  checks.push(['website/install.sh', shMatch?.[1] === base, shMatch?.[1]]);

  const ps1Match = installPs1.match(/else\s*\{\s*'v(\d+\.\d+\.\d+)'/);
  checks.push(['website/install.ps1', ps1Match?.[1] === base, ps1Match?.[1]]);

  if (expectedTag) {
    const cleanTag = expectedTag.replace(/^v/, '');
    assertSemver(cleanTag, '--tag');
    checks.push([`tag (${expectedTag})`, cleanTag === base, cleanTag]);
  }

  const failed = checks.filter(([, ok]) => !ok);
  if (failed.length > 0) {
    for (const [name, , actual] of failed) {
      console.error(`Version mismatch in ${name}: expected ${base}, got ${actual}`);
    }
    process.exit(1);
  }
  console.log(`All version references verified cleanly at ${base}`);
}

if (checkOnly) {
  await checkAll(tagArg);
} else {
  const nextVer = targetVerArg || (await getCurrentVersion());
  await syncAll(nextVer);
  await checkAll(tagArg);
}
