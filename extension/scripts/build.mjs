import { build } from 'esbuild';
import { cp, mkdir, readdir, rm, utimes } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

const EXPECTED_TOP_LEVEL = new Set([
  'manifest.json',
  'bridge.js',
  'content.js',
  'content.css',
  'background.js',
  'popup.js',
  'popup.html',
  'popup.css',
  'icons',
]);
const EXPECTED_ICONS = new Set(['icon16.png', 'icon48.png', 'icon128.png']);

async function pruneUnexpected(dir, allowed) {
  const entries = await readdir(dir, { withFileTypes: true });
  await Promise.all(
    entries
      .filter((entry) => !allowed.has(entry.name))
      .map((entry) => rm(path.join(dir, entry.name), { recursive: true, force: true })),
  );
}

async function main() {
  // 原地覆盖更新 extension/dist，避免整目录删除重建导致 Windows 下 Chrome 扩展「重新加载」沿用旧句柄
  await mkdir(path.join(distDir, 'icons'), { recursive: true });

  await Promise.all([
    build({
      entryPoints: [path.join(rootDir, 'src/bridge.ts')],
      bundle: true,
      format: 'iife',
      target: ['chrome120'],
      outfile: path.join(distDir, 'bridge.js'),
    }),
    build({
      entryPoints: [path.join(rootDir, 'src/content.ts')],
      bundle: true,
      format: 'iife',
      target: ['chrome120'],
      outfile: path.join(distDir, 'content.js'),
    }),
    build({
      entryPoints: [path.join(rootDir, 'src/background.ts')],
      bundle: true,
      format: 'esm',
      target: ['chrome120'],
      outfile: path.join(distDir, 'background.js'),
    }),
    build({
      entryPoints: [path.join(rootDir, 'src/popup/popup.ts')],
      bundle: true,
      format: 'esm',
      target: ['chrome120'],
      outfile: path.join(distDir, 'popup.js'),
    }),
  ]);

  const manifestDest = path.join(distDir, 'manifest.json');
  await Promise.all([
    cp(path.join(rootDir, 'manifest.json'), manifestDest, { force: true }),
    cp(path.join(rootDir, 'src/content.css'), path.join(distDir, 'content.css'), { force: true }),
    cp(path.join(rootDir, 'src/popup/popup.html'), path.join(distDir, 'popup.html'), { force: true }),
    cp(path.join(rootDir, 'src/popup/popup.css'), path.join(distDir, 'popup.css'), { force: true }),
    cp(path.join(rootDir, 'assets/icons/icon16.png'), path.join(distDir, 'icons/icon16.png'), { force: true }),
    cp(path.join(rootDir, 'assets/icons/icon48.png'), path.join(distDir, 'icons/icon48.png'), { force: true }),
    cp(path.join(rootDir, 'assets/icons/icon128.png'), path.join(distDir, 'icons/icon128.png'), { force: true }),
  ]);

  const now = new Date();
  await utimes(manifestDest, now, now);
  await Promise.all([
    pruneUnexpected(distDir, EXPECTED_TOP_LEVEL),
    pruneUnexpected(path.join(distDir, 'icons'), EXPECTED_ICONS),
  ]);

  console.log('Built SayOnX extension to extension/dist');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
