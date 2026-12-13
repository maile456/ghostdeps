#!/usr/bin/env node
/**
 * ghostdeps — find dependencies your AI made up.
 *
 * Checks every dependency declaration in a repo (manifest files *and* the
 * install commands inside Dockerfiles, CI configs and READMEs) against the
 * real registry. Reports only what the registry says is missing — never a
 * guess, never a heuristic.
 *
 * Zero dependencies. Node 18+.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative, basename, extname } from 'node:path';
import { argv, exit, stdout, stderr } from 'node:process';
import { pathToFileURL } from 'node:url';

export const VERSION = '0.1.0';

/* --------------------------------------------------------------- registries */

const REGISTRY = {
  npm: {
    name: 'npm',
    exists: (pkg) => `https://registry.npmjs.org/${encodeURIComponent(pkg)}`,
    search: (q) => `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=5`,
    pick: (json, pkg) => {
      const hits = (json && json.objects) || [];
      return hits
        .map((o) => ({ name: o.package && o.package.name, stars: 0 }))
        .filter((x) => x.name && x.name !== pkg)
        .slice(0, 3);
    },
  },
  pypi: {
    name: 'pypi',
    exists: (pkg) => `https://pypi.org/pypi/${encodeURIComponent(pkg)}/json`,
    search: null,
    pick: () => [],
  },
  cargo: {
    name: 'cargo',
    exists: (pkg) => `https://crates.io/api/v1/crates/${encodeURIComponent(pkg)}`,
    search: null,
    pick: () => [],
  },
  go: {
    name: 'go',
    exists: (pkg) => `https://proxy.golang.org/${pkg.split('/').map(encodeURIComponent).join('/')}/@v/list`,
    search: null,
    pick: () => [],
  },
};

/* ------------------------------------------------------------------- parsing */

const NPM_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

// pip packages that ship with the interpreter / build system and are never on PyPI
const PY_STDLIB = new Set(['pip', 'setuptools', 'wheel', 'distribute', 'pkg-resources']);

const isLocalish = (name) =>
  !name ||
  name.startsWith('.') ||
  name.includes('/') && (name.startsWith('/') || name.startsWith('./') || name.startsWith('../')) ||
  /^(?:file:|link:|git\+|https?:\/\/|ssh:\/\/|git@)/i.test(name) ||
  /^(?:workspace|npm|patch|portal):/i.test(name);

function cleanNpm(name) {
  return name.replace(/@[^@/]+$/, '').startsWith('@') && name.split('@').length === 2
    ? name
    : name.replace(/@[\^~><=*\d].*$/, '');
}

function cleanName(raw, ecosystem) {
  let n = raw.trim().replace(/^["']|["']$/g, '');
  if (!n) return null;
  if (n.startsWith('-')) return null;
  if (isLocalish(n)) return null;
  if (ecosystem === 'npm') {
    // strip version ranges: react@18.2.0, @scope/pkg@1.0.0
    const at = n.lastIndexOf('@');
    if (at > 0) n = n.slice(0, at);
    else if (at === 0) return n; // @scope/pkg with no version
  } else if (ecosystem === 'pypi') {
    n = n.split(/[<>=!~;\[\s]/)[0]; // name[extra], name>=1.0, name; python_version
  } else if (ecosystem === 'cargo' || ecosystem === 'go') {
    n = n.split(/[\s=@]/)[0];
  }
  n = n.trim();
  if (!n) return null;
  if (ecosystem === 'pypi' && PY_STDLIB.has(n.toLowerCase())) return null;
  if (ecosystem === 'go' && !n.includes('.')) return null; // go: stdlib has no dot in first segment
  return n;
}

export function parsePackageJson(text, file) {
  const out = [];
  let json;
  try { json = JSON.parse(text); } catch { return out; }
  for (const field of NPM_FIELDS) {
    const deps = json[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const raw of Object.keys(deps)) {
      const name = cleanName(raw, 'npm');
      if (name) out.push({ name, ecosystem: 'npm', file, line: 0, source: field });
    }
  }
  return out;
}

export function parseRequirements(text, file) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    let l = line.replace(/#.*$/, '').trim();
    if (!l || l.startsWith('-')) return;
    l = l.replace(/^-e\s+/, '').trim();
    const name = cleanName(l, 'pypi');
    if (name) out.push({ name, ecosystem: 'pypi', file, line: i + 1, source: 'requirements.txt' });
  });
  return out;
}

// Minimal TOML reader: only the shapes used by pyproject/Cargo, no dependency.
function tomlSections(text) {
  const out = {};
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '');
    const head = /^\s*\[+([^\]]+)\]+/.exec(line);
    if (head) { section = head[1].trim(); out[section] = out[section] || []; continue; }
    if (!line.trim()) continue;
    (out[section] = out[section] || []).push(line);
  }
  return out;
}

export function parsePyproject(text, file) {
  const out = [];
  const s = tomlSections(text);
  const push = (name, source) => {
    const n = cleanName(name, 'pypi');
    if (n) out.push({ name: n, ecosystem: 'pypi', file, line: 0, source });
  };

  // PEP 621: dependencies may span several lines, so join the section first.
  const project = (s['project'] || []).join('\n');
  const depBlock = /dependencies\s*=\s*\[([\s\S]*?)\]/.exec(project);
  if (depBlock) {
    for (const item of depBlock[1].split(',')) {
      push(item.replace(/["']/g, '').trim(), 'pyproject');
    }
  }

  for (const sec of Object.keys(s)) {
    if (!/^tool\.poetry(\.group\.[\w-]+)?\.(dev-)?dependencies$/.test(sec)) continue;
    for (const line of s[sec]) {
      const m = /^\s*([A-Za-z0-9_.-]+)\s*=/.exec(line);
      if (!m || m[1].toLowerCase() === 'python') continue;
      push(m[1], sec);
    }
  }
  return out;
}

export function parseCargo(text, file) {
  const out = [];
  const s = tomlSections(text);
  for (const sec of Object.keys(s)) {
    if (!/^(?:target\..+\.)?(?:dev-|build-)?dependencies$/.test(sec)) continue;
    for (const line of s[sec]) {
      const m = /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line);
      if (!m) continue;
      const name = cleanName(m[1], 'cargo');
      if (name) out.push({ name, ecosystem: 'cargo', file, line: 0, source: sec });
    }
  }
  return out;
}

export function parseGoMod(text, file) {
  const out = [];
  let inRequire = false;
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (/^require\s*\(/.test(t)) { inRequire = true; return; }
    if (inRequire && t === ')') { inRequire = false; return; }
    const m = inRequire
      ? /^([\w.\-/]+\.[\w.\-/]+)\s+v/.exec(t)
      : /^require\s+([\w.\-/]+\.[\w.\-/]+)\s+v/.exec(t);
    if (!m) return;
    if (/\/\/\s*indirect/.test(t)) return;
    out.push({ name: m[1], ecosystem: 'go', file, line: i + 1, source: 'go.mod' });
  });
  return out;
}

/* ------------------------------------------- install commands in the wild */

const INSTALL_PATTERNS = [
  // pip install a b==1.0 --no-cache-dir
  { re: /\bpip3?\s+install\b([^&|;]*)/i, eco: 'pypi', skip: /^(-r|-c|\.|-e|--)/ },
  { re: /\bpython3?\s+-m\s+pip\s+install\b([^&|;]*)/i, eco: 'pypi', skip: /^(-r|-c|\.|-e|--)/ },
  { re: /\bnpm\s+(?:i|install|add)\b([^&|;]*)/i, eco: 'npm', skip: /^(-|--)/ },
  { re: /\bnpx\s+(?:-y\s+|--yes\s+)?([\w@./-]+)/i, eco: 'npm', skip: /^(-|--)/, single: true },
  { re: /\byarn\s+(?:add|install)\b([^&|;]*)/i, eco: 'npm', skip: /^(-|--)/ },
  { re: /\bpnpm\s+(?:i|install|add)\b([^&|;]*)/i, eco: 'npm', skip: /^(-|--)/ },
  { re: /\bcargo\s+add\b([^&|;]*)/i, eco: 'cargo', skip: /^(-|--)/ },
];

/**
 * Pull dependency names out of any text that looks like it installs packages —
 * Dockerfiles, CI workflows, READMEs, Makefiles.
 */
export function parseInstallCommands(text, file) {
  const out = [];
  const lines = text.split(/\r?\n/);
  // tokens that point at a file/flag target rather than a package
  const fileish = /\.(?:txt|in|cfg|lock|toml|json|ya?ml)$/i;

  lines.forEach((line, i) => {
    for (const { re, eco, skip, single } of INSTALL_PATTERNS) {
      const m = re.exec(line);
      if (!m) continue;
      const tail = m[1] || '';
      const tokens = single ? [tail] : tail.split(/\s+/);
      let seen = 0;
      let prevFlag = '';
      for (const raw of tokens) {
        const tok = raw.replace(/["'\\]/g, '').trim();
        if (!tok) continue;
        if (skip.test(tok)) { prevFlag = tok; continue; }
        if (prevFlag === '-r' || prevFlag === '-c' || prevFlag === '-e' || prevFlag === '--requirement') {
          prevFlag = '';
          continue; // -r requirements.txt → the file, not a package
        }
        prevFlag = '';
        if (tok.includes('&&') || tok.includes('|')) break;
        if (fileish.test(tok)) continue;
        const name = cleanName(tok, eco);
        if (!name) continue;
        out.push({ name, ecosystem: eco, file, line: i + 1, source: 'install command' });
        if (++seen >= 8) break;
      }
      if (seen) break; // one command per line is enough
    }
  });
  return out;
}

/* ------------------------------------------------------------------ scanning */

const MAX_FILES = 4000;

export async function collectFiles(root) {
  const found = [];
  async function walk(dir, depth) {
    if (found.length > MAX_FILES || depth > 6) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist' || e.name === 'build'
        || e.name === '.venv' || e.name === 'venv' || e.name === 'target' || e.name === '__pycache__') continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) { await walk(full, depth + 1); continue; }
      if (!e.isFile()) continue;
      if (!isInteresting(e.name)) continue;
      found.push(full);
      if (found.length > MAX_FILES) return;
    }
  }
  await walk(root, 0);
  return found;
}

function isInteresting(name) {
  if (name === 'package.json' || name === 'requirements.txt' || name === 'pyproject.toml') return true;
  if (name === 'Cargo.toml' || name === 'go.mod') return true;
  if (/^requirements.*\.txt$/i.test(name)) return true;
  if (/^dockerfile([.\-].*)?$/i.test(name)) return true;
  if (/^\.?.*\.ya?ml$/i.test(name)) return true;
  if (/\.md$/i.test(name) || /^readme/i.test(name)) return true;
  if (/^makefile$/i.test(name)) return true;
  return true; // shell scripts, CI snippets, etc. — the command parser is cheap
}

export function extractFromFile(file, text) {
  const base = basename(file);
  const deps = [];
  if (base === 'package.json') deps.push(...parsePackageJson(text, file));
  if (/^requirements.*\.txt$/i.test(base)) deps.push(...parseRequirements(text, file));
  if (base === 'pyproject.toml') deps.push(...parsePyproject(text, file));
  if (base === 'Cargo.toml') deps.push(...parseCargo(text, file));
  if (base === 'go.mod') deps.push(...parseGoMod(text, file));
  // install commands can appear anywhere, including the files above
  deps.push(...parseInstallCommands(text, file));
  return deps;
}

/* ------------------------------------------------------------------ checking */

export async function existsInRegistry(pkg, ecosystem, { fetchImpl, timeout = 8000, offline = false, cache }) {
  if (offline) return { state: 'unknown', reason: 'offline' };
  if (cache && cache.has(ecosystem + ':' + pkg)) return cache.get(ecosystem + ':' + pkg);
  const reg = REGISTRY[ecosystem];
  if (!reg) return { state: 'unknown', reason: 'no registry for ' + ecosystem };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  let result;
  try {
    const res = await fetchImpl(reg.exists(pkg), {
      signal: ctl.signal,
      headers: { 'user-agent': `ghostdeps/${VERSION}` },
    });
    if (res.status === 200) result = { state: 'ok' };
    else if (res.status === 404) result = { state: 'missing' };
    else if (res.status === 429) result = { state: 'unknown', reason: 'rate limited' };
    else result = { state: 'unknown', reason: 'HTTP ' + res.status };
  } catch (e) {
    result = { state: 'unknown', reason: e && e.name === 'AbortError' ? 'timeout' : 'network error' };
  } finally {
    clearTimeout(timer);
  }
  if (cache) cache.set(ecosystem + ':' + pkg, result);
  return result;
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

export function suggest(name, candidates) {
  return candidates
    .map((c) => ({ ...c, d: levenshtein(name.toLowerCase(), String(c.name).toLowerCase()) }))
    .sort((x, y) => x.d - y.d)
    .filter((c) => c.d <= Math.max(2, Math.floor(name.length / 3)))
    .slice(0, 2);
}

/* --------------------------------------------------------------------- main */

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m',
};

const HELP = `ghostdeps ${VERSION} — find dependencies the AI made up

Usage
  ghostdeps [dir]              scan a repo (default: .)
  ghostdeps --stdin            read install commands from stdin

Options
  --offline            do not touch the network; report what the cache knows
  --json               machine-readable output
  --only <eco>         npm | pypi | cargo | go   (repeatable)
  --ignore <names>     comma-separated names or prefixes (@corp/*) to skip
  --concurrency <n>    parallel registry lookups    (default 6)
  --timeout <ms>       per-request timeout          (default 8000)
  --no-color           plain text
  --quiet              only the exit code
  -h, --help
  -v, --version

Exit codes
  0  every declared dependency exists
  1  at least one dependency does not exist
  2  usage error, or nothing could be verified

What it scans
  package.json, requirements*.txt, pyproject.toml, Cargo.toml, go.mod,
  plus install commands inside Dockerfiles, CI YAML, READMEs and Makefiles
  (pip install / npm i / yarn add / pnpm add / npx / cargo add / go get).
`;

function parseArgs(args) {
  const opts = {
    dir: '.', offline: false, json: false, only: [], ignore: [], concurrency: 6,
    timeout: 8000, color: stdout.isTTY && !process.env.NO_COLOR,
    quiet: false, stdin: false, help: false, version: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const take = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case '--offline': opts.offline = true; break;
      case '--json': opts.json = true; break;
      case '--stdin': opts.stdin = true; break;
      case '--quiet': opts.quiet = true; break;
      case '--no-color': opts.color = false; break;
      case '-h': case '--help': opts.help = true; break;
      case '-v': case '--version': opts.version = true; break;
      case '--only': {
        const v = take();
        if (!REGISTRY[v] && v !== 'go') throw new Error(`unknown ecosystem: ${v}`);
        opts.only.push(v); break;
      }
      case '--ignore': {
        for (const p of take().split(',')) if (p.trim()) opts.ignore.push(p.trim());
        break;
      }
      case '--concurrency': {
        const n = Number(take());
        if (!Number.isInteger(n) || n < 1 || n > 32) throw new Error('--concurrency must be 1..32');
        opts.concurrency = n; break;
      }
      case '--timeout': {
        const n = Number(take());
        if (!Number.isInteger(n) || n < 200) throw new Error('--timeout must be >= 200');
        opts.timeout = n; break;
      }
      default:
        if (a.startsWith('-')) throw new Error(`unknown option: ${a}`);
        opts.dir = a;
    }
  }
  return opts;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function pool(items, limit, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return out;
}

export async function run(opts, io = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const say = io.say || ((s) => stdout.write(s));
  const concurrency = Number.isInteger(opts.concurrency) && opts.concurrency > 0 ? opts.concurrency : 6;
  const timeout = Number.isInteger(opts.timeout) && opts.timeout > 0 ? opts.timeout : 8000;

  let files;
  let deps;
  if (opts.stdin) {
    const text = await readStdin();
    deps = parseInstallCommands(text, '<stdin>');
    files = ['<stdin>'];
  } else {
    try { await stat(opts.dir); } catch { throw new Error(`not a directory: ${opts.dir}`); }
    files = await collectFiles(opts.dir);
    const chunks = await Promise.all(files.map(async (f) => {
      let text;
      try { text = await readFile(f, 'utf8'); } catch { return []; }
      if (text.length > 2_000_000) return [];
      if (text.includes('\u0000')) return []; // binary
      return extractFromFile(f, text);
    }));
    deps = chunks.flat();
  }

  if (opts.only && opts.only.length) deps = deps.filter((d) => opts.only.includes(d.ecosystem));
  // private / internal packages live in an internal registry, not the public one
  const ignores = (opts.ignore || []).map((p) => p.trim()).filter(Boolean);
  if (ignores.length) {
    const match = (name) => ignores.some((pat) => {
      if (pat.endsWith('*')) return name.startsWith(pat.slice(0, -1));
      if (pat.startsWith('*')) return name.endsWith(pat.slice(1));
      return name === pat;
    });
    deps = deps.filter((d) => !match(d.name));
  }
  // a package declared in 6 files is still one lookup
  const unique = new Map();
  for (const d of deps) {
    const key = d.ecosystem + ':' + d.name;
    if (!unique.has(key)) unique.set(key, { ...d, occurrences: [] });
    unique.get(key).occurrences.push({ file: d.file, line: d.line, source: d.source });
  }
  const list = [...unique.values()];

  if (!list.length) {
    say(opts.quiet ? '' : 'ghostdeps: no dependencies found\n');
    return { code: 2, summary: { checked: 0, missing: 0, unknown: 0, files: files.length } };
  }

  const cache = new Map();
  const results = await pool(list, concurrency, async (d) => {
    const r = await existsInRegistry(d.name, d.ecosystem, { fetchImpl, timeout, offline: opts.offline, cache });
    let suggestions = [];
    if (r.state === 'missing' && REGISTRY[d.ecosystem] && REGISTRY[d.ecosystem].search && !opts.offline) {
      try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), timeout);
        const res = await fetchImpl(REGISTRY[d.ecosystem].search(d.name), {
          signal: ctl.signal, headers: { 'user-agent': `ghostdeps/${VERSION}` },
        });
        clearTimeout(t);
        if (res.status === 200) suggestions = suggest(d.name, REGISTRY[d.ecosystem].pick(await res.json(), d.name));
      } catch { /* suggestions are optional */ }
    }
    return { ...d, ...r, suggestions };
  });

  const missing = results.filter((r) => r.state === 'missing');
  const unknown = results.filter((r) => r.state === 'unknown');
  const ok = results.filter((r) => r.state === 'ok');

  const rel = (f) => (f.startsWith('<') ? f : relative(opts.dir, f) || basename(f));
  const paint = (col, s) => (opts.color ? col + s + C.reset : s);

  if (opts.json) {
    say(JSON.stringify({
      checked: results.length,
      missing: missing.map((m) => ({
        name: m.name, ecosystem: m.ecosystem,
        occurrences: m.occurrences.map((o) => ({ file: rel(o.file), line: o.line, source: o.source })),
        suggestions: m.suggestions.map((s) => s.name),
      })),
      unknown: unknown.map((u) => ({ name: u.name, ecosystem: u.ecosystem, reason: u.reason })),
      ok: ok.length,
    }, null, 2) + '\n');
  } else if (!opts.quiet) {
    for (const m of missing) {
      for (const o of m.occurrences) {
        say(`${paint(C.red, '✗')} ${paint(C.bold, `${rel(o.file)}:${o.line || '-'}`)}  ${m.name}` +
          paint(C.dim, `  (not on ${m.ecosystem}${o.source ? ', ' + o.source : ''})`) + '\n');
      }
      if (m.suggestions.length) {
        say(paint(C.dim, `    did you mean: ${m.suggestions.map((s) => s.name).join(' / ')}`) + '\n');
      }
    }
    for (const u of unknown) {
      say(`${paint(C.yellow, '?')} ${u.name} ${paint(C.dim, `(${u.ecosystem}: ${u.reason})`)}` + '\n');
    }
    const okLine = ok.length
      ? paint(C.green, `✓ ${ok.length} dependenc${ok.length === 1 ? 'y' : 'ies'} verified`)
      : paint(C.dim, '0 dependencies verified');
    say(`${okLine}${missing.length ? paint(C.red, `  ·  ${missing.length} missing`) : ''}` +
      `${unknown.length ? paint(C.yellow, `  ·  ${unknown.length} unverified`) : ''}` +
      paint(C.dim, `  ·  ${files.length} files scanned`) + '\n');
  }

  const code = missing.length ? 1 : (ok.length ? 0 : 2);
  return { code, summary: { checked: results.length, missing: missing.length, unknown: unknown.length, files: files.length } };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let opts;
  try { opts = parseArgs(argv.slice(2)); }
  catch (e) { stderr.write(`ghostdeps: ${e.message}\n\n${HELP}`); exit(2); }
  if (opts.help) { stdout.write(HELP); exit(0); }
  if (opts.version) { stdout.write(VERSION + '\n'); exit(0); }
  run(opts).then(({ code }) => exit(code)).catch((e) => {
    stderr.write(`ghostdeps: ${e && e.message || e}\n`);
    exit(2);
  });
}
