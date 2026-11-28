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
  readFile('node_modules/fmhy-webstream/LICENSE.txt').then(data => writeAsset('app-build/FMHY-WebStream-LICENSE.txt', data)),
  readFile('node_modules/hls.js/dist/hls.light.min.js').then(data => writeAsset('app-build/hls.js', data)),
  access('app-build/filters.bin').catch(async () => {
    const filters = await FiltersEngine.fromPrebuiltAdsAndTracking((url, options) =>
      fetch(url, { ...options, signal: AbortSignal.timeout(20_000) }));
    await writeAsset('app-build/filters.bin', filters.serialize());
  }),
]);
