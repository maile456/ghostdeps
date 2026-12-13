# Launch copy — ghostdeps

## GitHub About (repo description)

> Find dependencies the AI made up. Checks manifests AND the install commands inside Dockerfiles, CI configs and READMEs against the real registries. Only a registry 404 counts as missing.

**Topics (11):**
`slopsquatting` `hallucination` `dependencies` `supply-chain` `npm` `pypi` `cargo` `dockerfile` `ci` `cli` `zero-dependency`

---

## Show HN

Title: **Show HN: ghostdeps – find the packages your AI invented, including the ones in your Dockerfile**

Body:

An agent drops `RUN pip install fastapi-magic-router` into your Dockerfile. Your `requirements.txt` is untouched, so nothing in your usual tooling sees it. The build fails 40 seconds later, or — if someone already registered that name — it succeeds and runs their code.

ghostdeps reads both the manifests *and* the install commands:

```
$ ghostdeps .
✗ .github/workflows/ci.yml:9  ts-node-not-real        (not on npm, install command)
✗ package.json                react-hooks-next        (not on npm, dependencies)
✗ requirements.txt:4          langchain-community-utils (not on pypi, requirements.txt)
✗ Cargo.toml                  serde-fake-derive       (not on cargo, dependencies)
✓ 12 dependencies verified  ·  7 missing  ·  7 files scanned
```

One rule, no guessing: a registry **404** means missing. Timeout, 429, network error → `unknown`, printed separately, never fails the build. `--ignore '@corp/*'` for private packages.

It is deliberately not a platform. `skylos` already does the full 8-command-groups + Cloud + VS Code thing, and it is good at it. I wanted one screen and one question, and I could not find anything that read the install commands in Dockerfiles and CI YAML — which is where agents actually put package names now.

```
npx ghostdeps .
```

Zero deps, Node 18+. 21 tests.

Things I expect to be wrong: the Go proxy returns 404 for modules that exist but have no tagged versions, and PyPI has no free search endpoint so suggestions are npm-only. If your repo trips on either, tell me and I'll fix the rule.

---

## Reddit (r/devops)

Title: **AI agents put fake package names in Dockerfiles and CI, not package.json — so I wrote a checker that reads those too**

The manifests stay clean. The fake package lands in a `RUN pip install` line or a workflow step, and you find out 40 seconds into the build.

```
$ ghostdeps .
✗ .github/workflows/ci.yml:9  ts-node-not-real  (not on npm, install command)
✗ README.md:4                 react-hooks-next  (not on npm, install command)
✓ 12 dependencies verified  ·  7 missing
```

Only a registry 404 counts as missing. Network errors become `unknown` and never fail the build. `--ignore '@corp/*'` for internal packages.

Deliberately small: no dashboard, no account, no LLM. Curious whether Go module proxying and PEP 621 parsing hold up on real repos — that's where I'd expect breakage.

---

## V2EX

标题：**AI 把假包写进 Dockerfile 和 CI，而不是 package.json，所以我写了个连安装命令一起查的工具**

manifest 是干净的，假包藏在 `RUN pip install` 或者 workflow 的某一行里，等到构建 40 秒后失败才发现。

```
$ ghostdeps .
✗ .github/workflows/ci.yml:9  ts-node-not-real  (not on npm, install command)
✗ README.md:4                 react-hooks-next  (not on npm, install command)
✓ 12 dependencies verified  ·  7 missing
```

只有 registry 返回 404 才算缺失；超时、429、网络错误都标成 unknown，不让构建挂。内部包用 `--ignore '@corp/*'`。

刻意做小：没有面板、不用账号、不调模型。想听听大家仓库里 Go module 和 pyproject 的解析会不会翻车——那两块我最可能写错。

---

## 发布检查清单

- [x] `npm test` 21/21
- [x] 真实 registry 跑过（7 个假包报出，12 个真包通过）
- [x] fixtures 里全是虚构名字，无真实公司/域名
- [ ] 仓库公开
- [ ] About + Topics
- [ ] npm 发布：`npm publish --registry=https://registry.npmjs.org --access public`
