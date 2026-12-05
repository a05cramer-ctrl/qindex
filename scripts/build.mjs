// Bundles each endpoint handler into one self-contained CommonJS file in api/.
// Vercel then deploys api/*.js as they are (no install, no build step there), which avoids the
// "require() of ES Module" failure that @solana/web3.js -> rpc-websockets -> uuid causes when
// Vercel traces node_modules itself. The sources (src/) are ESM.
//
//   npm run build            writes api/<name>.js
//   buildAll(dir)            same bundles into another folder (the tests use it to check that
//                            the committed api/ files match src/)

import { build } from 'esbuild';
import { statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const names = ['rpc', 'stats', 'crank', 'fee', 'basket'];

export async function buildAll(outdir = join(root, 'api')) {
  await build({
    absWorkingDir: root,
    entryPoints: Object.fromEntries(names.map((n) => [n, `src/handlers/${n}.js`])),
    outdir: resolve(outdir),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
    // Vercel calls module.exports(req, res)
    footer: { js: 'module.exports = module.exports.default || module.exports;' },
  });
  return names.map((n) => ({ name: n, file: join(resolve(outdir), `${n}.js`), bytes: statSync(join(resolve(outdir), `${n}.js`)).size }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const b of await buildAll()) console.log(`api/${b.name}.js  ${b.bytes} bytes (${(b.bytes / 1024).toFixed(0)} kB)`);
}
