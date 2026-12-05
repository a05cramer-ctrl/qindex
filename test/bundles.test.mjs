// The deployable files. Vercel loads api/<name>.js with require(); with
// --no-experimental-require-module a bundle that still pulls an ES module in fails exactly the
// way it would fail there. Also: vercel.json, the Action and .gitignore agree with the code.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as C from '../src/constants.js';
import { buildAll, names, root } from '../scripts/build.mjs';

const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
const ALL = ['basket', 'crank', 'fee', 'rpc', 'stats'];

test('five functions', () => {
  assert.deepEqual([...names].sort(), ALL);
  assert.deepEqual(fs.readdirSync(path.join(root, 'src', 'handlers')).sort(), ALL.map((n) => `${n}.js`));
});

for (const name of ALL) {
  test(`api/${name}.js loads with require() under Vercel's runtime rule and exports a handler`, () => {
    assert.ok(fs.existsSync(path.join(root, 'api', `${name}.js`)), 'run `npm run build` first');
    const r = spawnSync(
      process.execPath,
      ['--no-experimental-require-module', '-e', `const h = require('./api/${name}.js'); process.stdout.write(typeof h + ':' + h.length)`],
      { cwd: root, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH } },
    );
    assert.equal(r.status, 0, r.stderr.slice(-800));
    assert.equal(r.stdout, 'function:2', 'module.exports is (req, res) => ...');
  });
}

/** Runs every bundle once in a child process with only the given environment; fetch is a tripwire. */
function askBundles(env, requests) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qindex-root-'));
  const script = `
    const reqs = ${JSON.stringify(requests)};
    const out = {};
    (async () => {
      for (const [key, req] of Object.entries(reqs)) {
        const n = key.split(':')[0];
        const h = require(${JSON.stringify(path.join(root, 'api'))} + '/' + n + '.js');
        const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } };
        await h({ headers: {}, ...req }, res);
        out[key] = [res.statusCode, JSON.parse(res.body), globalThis.__net || 0];
      }
      process.stdout.write(JSON.stringify(out));
    })();`;
  const guard = `globalThis.fetch = () => { globalThis.__net = (globalThis.__net || 0) + 1; throw new Error('network used'); };`;
  const r = spawnSync(process.execPath, ['--no-experimental-require-module', '-e', guard + script], { cwd: dir, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr.slice(-800));
  return JSON.parse(r.stdout);
}

test('the bundles with no environment: calm answers, the crank answers only the secret, no secret leaks', () => {
  const out = askBundles({}, {
    rpc: { method: 'POST', url: '/api/rpc', body: { jsonrpc: '2.0', id: 1, method: 'getSlot' } },
    fee: { method: 'GET', url: '/api/fee' },
    'crank:get': { method: 'GET', url: '/api/crank' },
    'crank:post': { method: 'POST', url: '/api/crank', headers: { authorization: 'Bearer s3cret' } },
  });
  assert.equal(out.rpc[0], 503);
  assert.equal(out.rpc[2], 0, 'the proxy did not go anywhere');
  assert.deepEqual([out.fee[0], out.fee[1].error], [503, 'not_configured']);
  assert.deepEqual([out['crank:get'][0], out['crank:get'][1].error], [503, 'not_configured']);
  assert.deepEqual(out['crank:post'].slice(0, 2), [401, { ok: false, error: 'unauthorized' }]);
  const withSecret = askBundles({ CRON_SECRET: 's3cret' }, { crank: { method: 'POST', url: '/api/crank', headers: { authorization: 'Bearer s3cret' } } });
  assert.deepEqual([withSecret.crank[0], withSecret.crank[1].error], [503, 'not_configured'], 'no MASTER_SEED: the crank does not start');
});

test('the stats bundle with the network cut: 502 with every number null, no made-up values', () => {
  const out = askBundles({ MASTER_SEED: 'cd'.repeat(32), HELIUS_API_KEY: 'k-test-123456' }, { stats: { method: 'GET', url: '/api/stats' } });
  const [status, body] = out.stats;
  assert.equal(status, 502);
  assert.equal(body.ok, false);
  for (const k of ['fees_collected_sol', 'fees_collected_usd', 'qindex_burned', 'sol_usd', 'fee_wallet_sol']) assert.equal(body[k], null, k);
  assert.ok(body.errors.fees || body.errors.prices);
  assert.ok(!JSON.stringify(body).includes('k-test-123456'));
  assert.ok(!JSON.stringify(body).includes('cd'.repeat(32)));
});

test('the fee bundle with MASTER_SEED: same fee wallet as the source derivation', async () => {
  const seed = 'ef'.repeat(32);
  const out = askBundles({ MASTER_SEED: seed }, { fee: { method: 'GET', url: '/api/fee' }, crank: { method: 'GET', url: '/api/crank' } });
  const { makeKeys } = await import('../src/keys.js');
  const want = makeKeys(seed).fees().publicKey.toBase58();
  assert.equal(out.fee[1].fee_wallet, want);
  assert.equal(out.crank[1].fee_wallet, want);
  assert.equal(out.fee[1].fee_bps, 50);
});

test('api/ is up to date with src/ (rebuild and compare)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qindex-build-'));
  const built = await buildAll(dir);
  assert.equal(built.length, ALL.length);
  for (const b of built) {
    const committed = fs.readFileSync(path.join(root, 'api', `${b.name}.js`));
    assert.ok(committed.equals(fs.readFileSync(b.file)), `api/${b.name}.js is stale: run \`npm run build\``);
  }
});

test('vercel.json: five functions, the crank gets 60 s, nothing built there; package and ignores agree', () => {
  assert.deepEqual(Object.keys(vercel.functions).sort(), ALL.map((n) => `api/${n}.js`));
  assert.equal(vercel.functions['api/crank.js'].maxDuration, 60);
  assert.ok(C.CRANK_BUDGET_MS < vercel.functions['api/crank.js'].maxDuration * 1000);
  assert.equal(vercel.buildCommand, '');
  assert.deepEqual(fs.readdirSync(path.join(root, 'api')).sort(), ALL.map((n) => `${n}.js`), 'api/ holds the bundles and nothing else');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.engines.node, '26.x');
  assert.equal(pkg.dependencies, undefined, 'the deploy needs no install: everything is inside the bundles');
  const ignore = fs.readFileSync(path.join(root, '.vercelignore'), 'utf8').split('\n').map((l) => l.trim());
  for (const line of ['node_modules', 'src', 'test', 'scripts', '.github', '.env*']) assert.ok(ignore.includes(line), `.vercelignore has ${line}`);
  for (const keep of ['index.html', 'config.js', 'api']) assert.ok(!ignore.includes(keep), `${keep} ships`);
});

test('the Action rings every hour at :17 with the secret; .gitignore keeps .env* out', () => {
  const yml = fs.readFileSync(path.join(root, '.github', 'workflows', 'crank.yml'), 'utf8');
  assert.ok(yml.includes(`cron: "${C.CRANK_CRON}"`));
  assert.equal(C.CRANK_CRON, '17 * * * *');
  assert.match(yml, /workflow_dispatch/);
  assert.match(yml, /concurrency:/);
  assert.ok(yml.includes('SITE_URL: ${{ vars.SITE_URL }}'));
  assert.ok(yml.includes('CRON_SECRET: ${{ secrets.CRON_SECRET }}'));
  assert.match(yml, /exit 0/);
  assert.match(yml, /curl -sS --max-time 90 -X POST -H "Authorization: Bearer \$CRON_SECRET" "\$SITE_URL\/api\/crank"/);
  assert.ok(!/shipped/i.test(yml), 'nothing of a sister project is left in it');
  const gi = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').map((l) => l.trim().replace(/\/$/, ''));
  for (const line of ['.env*', 'node_modules', '.vercel']) assert.ok(gi.includes(line), `.gitignore has ${line}`);
});

test('no secret-looking value anywhere in the files that ship or are committed', () => {
  const files = ['vercel.json', '.github/workflows/crank.yml', ...fs.readdirSync(path.join(root, 'src')).filter((f) => /\.js$/.test(f)).map((f) => `src/${f}`),
    ...fs.readdirSync(path.join(root, 'src', 'handlers')).map((f) => `src/handlers/${f}`)];
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(!/api-key=[A-Za-z0-9-]{12,}/.test(text), `${f}: an RPC key`);
    assert.ok(!/\b[0-9a-f]{64}\b/i.test(text), `${f}: a 32-byte hex value`);
    assert.ok(!/Bearer [A-Za-z0-9]{20,}/.test(text), `${f}: a bearer token`);
  }
  assert.ok(!fs.readdirSync(root).some((f) => f.startsWith('.env')), 'no .env file in the folder');
});
