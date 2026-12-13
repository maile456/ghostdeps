# ghostdeps

**Your AI invented a package. This finds it before `npm install` does.**

```bash
$ ghostdeps .

✗ .github/workflows/ci.yml:9  ts-node-not-real       (not on npm, install command)
✗ README.md:4                 react-hooks-next       (not on npm, install command)
✗ package.json                react-hooks-next       (not on npm, dependencies)
✗ package.json                axios-retry-helper     (not on npm, devDependencies)
✗ requirements.txt:4          langchain-community-utils (not on pypi, requirements.txt)
✗ Cargo.toml                  serde-fake-derive      (not on cargo, dependencies)
✗ go.mod:7                    github.com/acme/not-a-real-module (not on go, go.mod)

✓ 12 dependencies verified  ·  7 missing  ·  7 files scanned
```

## Install

```bash
npx ghostdeps .            # once published to npm
node ghostdeps.mjs .       # or straight from this repo
```

Zero dependencies, Node 18+, no account, no config file, no LLM.

## Why not just check the manifest?

Because the fake package usually lands **somewhere else**. An agent writes `RUN pip install fastapi-magic-router` into your Dockerfile, or `npm i -D ts-node-not-real` into a CI step, or mentions it in the README. Your manifest stays clean; the build breaks — or worse, a squatter already registered that name and now runs code in your CI.

ghostdeps reads both:

| Source | What it extracts |
|---|---|
| `package.json` | dependencies / dev / peer / optional |
| `requirements*.txt` | every requirement, extras and markers stripped |
| `pyproject.toml` | PEP 621 `dependencies` and poetry groups |
| `Cargo.toml` | `[dependencies]`, `[dev-dependencies]`, `[build-dependencies]` |
| `go.mod` | `require` blocks, `// indirect` skipped |
| **Dockerfile** | `RUN pip install …`, `npm i …`, `yarn add …`, `cargo add …` |
| **CI YAML** | the same commands in workflow steps |
| **README / Makefile / shell** | any `pip install` / `npx` / `npm add` line |

## The one rule

**It only reports what the registry says is missing.** A `404` means missing. A timeout, a 429 or a network error means `unknown`, and unknown is never a failure — it is printed separately and does not fail the build.

```bash
ghostdeps . || exit 1     # exit 1 only when something is really missing
```

## Use it in CI

```yaml
- run: npx ghostdeps . --ignore '@yourcorp/*'
```

Exit codes: `0` everything exists · `1` something is missing · `2` nothing could be verified (offline, no deps found, bad args).

For monorepos and private registries, `--ignore` takes comma-separated names or prefixes:

```bash
ghostdeps . --ignore '@internal/*,my-private-pkg'
```

## Options

```
--ignore <names>     comma-separated names or prefixes (@corp/*) to skip
--only <eco>         npm | pypi | cargo | go   (repeatable)
--offline            never touch the network; everything becomes "unknown"
--json               machine-readable output
--concurrency <n>    parallel lookups (default 6)
--timeout <ms>       per-request timeout (default 8000)
--stdin              read install commands from stdin instead of a directory
--no-color, --quiet
```

## Honest boundaries

- **Existence only.** It answers "is this name registered on the public registry", not "is this package safe". A squatter's package exists and passes. Read the diff.
- **Needs the network.** `--offline` does not magically know anything — it reports everything as unverified. There is no bundled registry snapshot.
- **Suggestions are npm-only.** The npm search API gives us candidates for "did you mean"; PyPI, crates.io and the Go proxy have no equivalent free endpoint, so those only report the miss.
- **Private and internal packages need `--ignore`.** Anything living in your own registry will look missing to the public one — that is expected, not a bug.
- **Not a code scanner.** It does not read your imports for unused or hallucinated symbols; it reads dependency declarations and install commands.
- If your project's manifests use an exotic layout, add a parser — each one is ~15 lines in this file.

## Compared to the alternatives

`skylos` and friends are full code-checking platforms: 8 command groups, a Cloud dashboard, a VS Code extension. That is the right tool if you want a platform. ghostdeps is one screen of output for one question, and it is the only one that reads the install commands buried in Dockerfiles and CI — which is exactly where an agent puts a package name.

MIT licensed.

---

[中文说明](README.zh-CN.md)
