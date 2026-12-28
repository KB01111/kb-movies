import { build } from 'esbuild';
import { FiltersEngine } from '@ghostery/adblocker';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';

await mkdir('app-build', { recursive: true });

async function writeAsset(path, contents) {
  const staged = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(staged, contents);
    await rename(staged, path);
  } finally {
    await unlink(staged).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function fetchFilterText(url, options) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
      const text = await response.text();
      const trimmed = text.trim();
      if (!trimmed || trimmed.startsWith('<')) throw new Error(`Unexpected response from ${url}`);
      if (url.endsWith('.json')) JSON.parse(text);
      return new Response(text, { status: 200 });
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 1_000));
    }
  }
  throw lastError;
}

const requireClerkKey = process.argv.includes('--release');
const clerkConfig = {
  clerkPublishableKey: (process.env.CLERK_PUBLISHABLE_KEY || '').trim(),
  clerkFrontendApiHost: (process.env.CLERK_FRONTEND_API_HOST || '').trim(),
};
if (requireClerkKey && !clerkConfig.clerkPublishableKey) {
  throw new Error('CLERK_PUBLISHABLE_KEY is required to build a release installer.');
}

await Promise.all([
  build({
    entryPoints: ['src/resolver.cjs'],
    outfile: 'app-build/resolver.cjs',
    bundle: true,
    platform: 'node',
    target: 'node24',
    legalComments: 'linked',
    write: false,
  }).then(result => Promise.all(result.outputFiles.map(file => writeAsset(file.path, file.contents)))),
  build({
    entryPoints: ['src/ui/renderer.jsx'],
    outfile: 'app-build/renderer.js',
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome130'],
    jsx: 'automatic',
    legalComments: 'none',
  }),
  // Sandboxed preloads cannot require npm packages, so Clerk's preload bridge is
  // bundled into the one script Electron loads before context isolation runs.
  build({
    entryPoints: ['src/preload.cjs'],
    outfile: 'app-build/preload.cjs',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    external: ['electron'],
    legalComments: 'none',
  }),
  writeAsset('app-build/config.json', JSON.stringify(clerkConfig, null, 2)),
  readFile('node_modules/fmhy-webstream/LICENSE.txt').then(data => writeAsset('app-build/FMHY-WebStream-LICENSE.txt', data)),
  readFile('node_modules/hls.js/dist/hls.min.js').then(data => writeAsset('app-build/hls.js', data)),
  access('app-build/filters.bin').catch(async () => {
    const filters = await FiltersEngine.fromPrebuiltAdsAndTracking(fetchFilterText);
    await writeAsset('app-build/filters.bin', filters.serialize());
  }),
]);
