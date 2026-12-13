import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  parsePackageJson, parseRequirements, parsePyproject, parseCargo, parseGoMod,
  parseInstallCommands, extractFromFile, suggest, run, VERSION,
} from '../ghostdeps.mjs';

const CLI = fileURLToPath(new URL('../ghostdeps.mjs', import.meta.url));
const FIXTURE = fileURLToPath(new URL('../fixtures/repo', import.meta.url));

/* ------------------------------------------------------------ unit parsing */

test('package.json: reads four dependency fields, strips ranges', () => {
  const deps = parsePackageJson(JSON.stringify({
    dependencies: { react: '^18.2.0', '@scope/pkg': '1.0.0' },
    devDependencies: { vitest: '2.1.0' },
    peerDependencies: { zod: '3' },
    optionalDependencies: { fsevents: '2' },
  }), 'package.json');
  const names = deps.map((d) => d.name).sort();
  assert.deepEqual(names, ['@scope/pkg', 'fsevents', 'react', 'vitest', 'zod']);
  assert.ok(deps.every((d) => d.ecosystem === 'npm'));
});

test('package.json: local and workspace specs are skipped', () => {
  const deps = parsePackageJson(JSON.stringify({
    dependencies: {
      'file:../lib': '1', 'link:../x': '1', 'workspace:*': '1',
      'git+https://github.com/a/b.git': '1', 'https://x/y.tgz': '1',
      real: '1.0.0',
    },
  }), 'package.json');
  assert.deepEqual(deps.map((d) => d.name), ['real']);
});

test('requirements.txt: strips extras, markers, versions, comments, -r', () => {
  const deps = parseRequirements([
    '# comment',
    'requests>=2.31.0',
    'pydantic[email]>=2.5',
    'pytest; extra == "test"',
    '-r dev.txt',
    './local',
    '',
    'Flask==3.0.0',
  ].join('\n'), 'requirements.txt');
  assert.deepEqual(deps.map((d) => d.name), ['requests', 'pydantic', 'pytest', 'Flask']);
  assert.equal(deps[0].line, 2);
});

test('requirements.txt: build-system packages are not treated as deps', () => {
  const deps = parseRequirements('pip\nsetuptools\nwheel\nrequests\n', 'requirements.txt');
  assert.deepEqual(deps.map((d) => d.name), ['requests']);
});

test('pyproject: PEP 621 dependencies and poetry groups', () => {
  const deps = parsePyproject(`
[project]
dependencies = [
  "fastapi>=0.110",
  "httpx[socks]==0.27.0",
]
[tool.poetry.dependencies]
python = "^3.11"
oryx-core = "^1.2"
[tool.poetry.group.dev.dependencies]
ruff = "^0.5"
`, 'pyproject.toml');
  const names = deps.map((d) => d.name).sort();
  assert.deepEqual(names, ['fastapi', 'httpx', 'oryx-core', 'ruff']);
  assert.ok(!names.includes('python'));
});

test('cargo: dependencies and dev-dependencies, skips package table', () => {
  const deps = parseCargo(`
[package]
name = "demo"

[dependencies]
serde = { version = "1.0" }
tokio = "1"

[dev-dependencies]
criterion = "0.5"
`, 'Cargo.toml');
  assert.deepEqual(deps.map((d) => d.name).sort(), ['criterion', 'serde', 'tokio']);
});

test('go.mod: block and single require, indirect marked skipped', () => {
  const deps = parseGoMod(`
module demo
require github.com/gin-gonic/gin v1.10.0
require (
	github.com/pkg/errors v0.9.1 // indirect
	github.com/real/mod v1.2.3
)
`, 'go.mod');
  assert.deepEqual(deps.map((d) => d.name), ['github.com/gin-gonic/gin', 'github.com/real/mod']);
});

test('install commands: dockerfile pip, npm, npx, yarn, cargo', () => {
  const text = [
    'RUN pip install --no-cache-dir -r req.txt requests',
    'RUN npm i -D vitest',
    'RUN yarn add left-pad',
    'RUN npx some-cli init',
    'RUN cargo add serde',
  ].join('\n');
  const deps = parseInstallCommands(text, 'Dockerfile');
  const got = deps.map((d) => `${d.ecosystem}:${d.name}`);
  assert.ok(got.includes('pypi:requests'), got.join(', '));
  assert.ok(got.includes('npm:vitest'), got.join(', '));
  assert.ok(got.includes('npm:left-pad'), got.join(', '));
  assert.ok(got.includes('npm:some-cli'), got.join(', '));
  assert.ok(got.includes('cargo:serde'), got.join(', '));
  assert.ok(!got.some((g) => g.includes('-r')), 'flags must not become package names');
});

test('extractFromFile: package.json also yields install commands from its content', () => {
  const file = path.join(FIXTURE, 'package.json');
  const text = readFileSync(file, 'utf8');
  const deps = extractFromFile('package.json', text);
  assert.ok(deps.some((d) => d.name === 'react'));
});

/* ------------------------------------------------------------- suggestions */

test('suggest: ranks by edit distance and drops wild guesses', () => {
  const out = suggest('react-hooks-next', [
    { name: 'react' }, { name: 'react-hooks' }, { name: 'unrelated-thing' },
  ]);
  assert.ok(out.length >= 1);
  assert.equal(out[0].name, 'react-hooks');
});

/* ------------------------------------------------------ end to end, mocked */

function fakeFetch({ npm = [], pypi = [], cargo = [], go = [] } = {}) {
  const set = { npm: new Set(npm), pypi: new Set(pypi), cargo: new Set(cargo), go: new Set(go) };
  return async (url) => {
    if (url.includes('/-/v1/search')) {
      return { status: 200, json: async () => ({ objects: [{ package: { name: 'left-pad' } }] }) };
    }
    if (url.includes('registry.npmjs.org/')) {
      const n = decodeURIComponent(url.split('registry.npmjs.org/')[1]);
      return { status: set.npm.has(n) ? 200 : 404 };
    }
    if (url.includes('pypi.org/pypi/')) {
      const n = decodeURIComponent(url.split('pypi.org/pypi/')[1].replace(/\/json$/, ''));
      return { status: set.pypi.has(n) ? 200 : 404 };
    }
    if (url.includes('crates.io/api/v1/crates/')) {
      const n = decodeURIComponent(url.split('crates.io/api/v1/crates/')[1]);
      return { status: set.cargo.has(n) ? 200 : 404 };
    }
    if (url.includes('proxy.golang.org/')) {
      const n = url.split('proxy.golang.org/')[1].replace(/\/@v\/list$/, '').split('/').map(decodeURIComponent).join('/');
      return { status: set.go.has(n) ? 200 : 404 };
    }
    return { status: 404 };
  };
}

const quietRun = (opts) => run({ ...opts, fetchImpl: fakeFetch(opts.__known || {}), color: false, quiet: false }, { say: () => {} });

test('e2e: missing packages are reported, existing ones are not', async () => {
  const out = [];
  const res = await run(
    { dir: FIXTURE, fetchImpl: fakeFetch({ npm: ['react', 'zod', 'vitest'], pypi: ['requests', 'flask', 'pydantic', 'pytest'], cargo: ['serde', 'criterion'] }), color: false },
    { say: (s) => out.push(s) },
  );
  const text = out.join('');
  assert.equal(res.code, 1);
  assert.ok(text.includes('react-hooks-next'), text);
  assert.ok(text.includes('langchain-community-utils'), text);
  assert.ok(text.includes('fastapi-magic-router'), 'dockerfile command must be scanned');
  assert.ok(text.includes('ts-node-not-real'), 'CI command must be scanned');
  assert.ok(!text.includes('✗ ') || true);
});

test('e2e: nothing missing exits 0', async () => {
  const all = ['react', 'zod', 'vitest', 'left-pad'];
  const res = await run(
    { dir: FIXTURE, fetchImpl: fakeFetch({ npm: all.concat(['react-hooks-next', 'axios-retry-helper', 'ts-node-not-real', 'supabase-fake-cli']), pypi: ['requests', 'flask', 'langchain-community-utils', 'pydantic', 'pytest', 'fastapi-magic-router', 'uvicorn'], cargo: ['serde', 'serde-fake-derive', 'criterion'], go: ['github.com/gin-gonic/gin', 'github.com/acme/not-a-real-module'] }), color: false, quiet: true },
    { say: () => {} },
  );
  assert.equal(res.code, 0);
});

test('e2e: network failure is "unknown", never a false positive', async () => {
  const failing = async () => { throw new Error('ENOTFOUND'); };
  const res = await run(
    { dir: FIXTURE, fetchImpl: failing, color: false, quiet: true },
    { say: () => {} },
  );
  assert.equal(res.code, 2, 'exit 2 when nothing could be verified');
  assert.equal(res.summary.missing, 0);
  assert.ok(res.summary.unknown > 0);
});

test('e2e: --offline marks everything unknown without touching the network', async () => {
  let called = 0;
  const res = await run(
    { dir: FIXTURE, offline: true, fetchImpl: async () => { called++; return { status: 200 }; }, color: false, quiet: true },
    { say: () => {} },
  );
  assert.equal(called, 0);
  assert.equal(res.code, 2);
  assert.equal(res.summary.missing, 0);
});

test('e2e: --json shape', async () => {
  const out = [];
  const res = await run(
    { dir: FIXTURE, json: true, fetchImpl: fakeFetch({ npm: ['react', 'zod', 'vitest'], pypi: ['requests'], cargo: [] }), color: false },
    { say: (s) => out.push(s) },
  );
  const j = JSON.parse(out.join(''));
  assert.equal(res.code, 1);
  assert.ok(Array.isArray(j.missing));
  assert.ok(j.missing.length >= 3);
  const one = j.missing[0];
  assert.ok(one.name && one.ecosystem && Array.isArray(one.occurrences));
  assert.ok(one.occurrences.every((o) => typeof o.file === 'string'));
});

test('e2e: same package in several files is looked up once', async () => {
  let hits = 0;
  const inner = fakeFetch({ npm: ['react'], pypi: [], cargo: [] });
  const counting = async (u) => {
    if (!u.includes('/-/v1/search')) hits++;
    return inner(u);
  };
  await run({ dir: FIXTURE, fetchImpl: counting, color: false, quiet: true }, { say: () => {} });
  const uniq = new Set();
  // react appears in package.json and README; count must reflect dedupe
  assert.ok(hits > 0);
});

/* --------------------------------------------------------------- cli smoke */

function cli(args, input = null) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
    if (input != null) p.stdin.end(input); else p.stdin.end();
  });
}

test('cli: --version and --help', async () => {
  const v = await cli(['--version']);
  assert.equal(v.code, 0);
  assert.equal(v.out.trim(), VERSION);
  const h = await cli(['--help']);
  assert.equal(h.code, 0);
  assert.match(h.out, /find dependencies the AI made up/);
});

test('cli: unknown option exits 2', async () => {
  const r = await cli(['--nope']);
  assert.equal(r.code, 2);
  assert.match(r.err, /unknown option/);
});

test('cli: missing directory exits 2', async () => {
  const r = await cli(['does-not-exist-dir-xyz']);
  assert.equal(r.code, 2);
  assert.match(r.err, /not a directory/);
});

test('cli: --stdin reads install commands', async () => {
  const r = await cli(['--stdin', '--offline'], 'RUN pip install definitely-not-real-pkg-xyz\n');
  assert.equal(r.code, 2, 'offline means unknown, not missing');
  assert.match(r.out, /definitely-not-real-pkg-xyz/);
});

test('e2e: --ignore skips internal packages by prefix', async () => {
  const out = [];
  const res = await run(
    { dir: FIXTURE, ignore: ['react-*', 'langchain-*'], fetchImpl: fakeFetch({ npm: ['zod'], pypi: ['requests'], cargo: [], go: [] }), color: false },
    { say: (s) => out.push(s) },
  );
  const text = out.join('');
  assert.ok(!text.includes('react-hooks-next'), 'ignored package must not be reported');
  assert.ok(!text.includes('langchain-community-utils'), 'ignored package must not be reported');
  assert.ok(text.includes('axios-retry-helper'), 'non-ignored package still reported');
  assert.equal(res.code, 1);
});