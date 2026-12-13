# ghostdeps

**AI 给你编了一个不存在的包。ghostdeps 在 `npm install` 之前就把它揪出来。**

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

## 安装

```bash
npx ghostdeps .            # 发布到 npm 后
node ghostdeps.mjs .       # 或者直接跑仓库里的文件
```

零依赖，Node 18+，不用账号、不用配置文件、不调用大模型。

## 为什么不只查 manifest？

因为假包基本不写在 manifest 里。AI 会把 `RUN pip install fastapi-magic-router` 写进你的 Dockerfile，把 `npm i -D ts-node-not-real` 塞进 CI 步骤，或者在 README 里提一句。你的 manifest 干干净净，构建却挂了——更糟的是，有人早就抢注了那个名字，现在你的 CI 里跑着他的代码。

ghostdeps 两边都读：

| 来源 | 提取内容 |
|---|---|
| `package.json` | dependencies / dev / peer / optional |
| `requirements*.txt` | 每一条依赖，去掉 extras 和 markers |
| `pyproject.toml` | PEP 621 的 `dependencies` 和 poetry 分组 |
| `Cargo.toml` | `[dependencies]`、`[dev-dependencies]`、`[build-dependencies]` |
| `go.mod` | `require` 块，跳过 `// indirect` |
| **Dockerfile** | `RUN pip install …`、`npm i …`、`yarn add …`、`cargo add …` |
| **CI YAML** | 工作流步骤里的同类命令 |
| **README / Makefile / 脚本** | 任何 `pip install` / `npx` / `npm add` 行 |

## 唯一的一条规则

**只有 registry 明确说"没有"，才会报出来。** `404` 才算缺失；超时、429、网络错误一律算 `unknown`，单独列出，绝不让构建失败。

```bash
ghostdeps . || exit 1     # 只有真的缺失才返回 1
```

## 放进 CI

```yaml
- run: npx ghostdeps . --ignore '@yourcorp/*'
```

退出码：`0` 全部存在 · `1` 有缺失 · `2` 什么都没验证成（离线、没找到依赖、参数错误）。

私有包和 monorepo 用 `--ignore`，支持逗号分隔的名字或前缀：

```bash
ghostdeps . --ignore '@internal/*,my-private-pkg'
```

## 参数

```
--ignore <names>     逗号分隔的名字或前缀（@corp/*），跳过不查
--only <eco>         npm | pypi | cargo | go（可重复）
--offline            不联网，全部标成 unknown
--json               机器可读输出
--concurrency <n>    并发查询数（默认 6）
--timeout <ms>       单次请求超时（默认 8000）
--stdin              从 stdin 读安装命令，而不是扫目录
--no-color, --quiet
```

## 诚实的边界

- **只查存在性。** 它回答的是"这个名字在公共 registry 上注册过吗"，不是"这个包安全吗"。抢注的包是存在的，能通过检查。代码还是要自己看。
- **需要联网。** `--offline` 不会凭空知道任何事，它把所有依赖标成未验证。仓库里没有内置快照。
- **只有 npm 有"你是不是想装 X"的推荐。** npm 的搜索接口能给候选，PyPI / crates.io / Go proxy 没有等价的免费接口，那几个生态只报缺失。
- **私有包必须 `--ignore`。** 公司内部 registry 里的包在公共 registry 上当然查不到，这是预期行为，不是 bug。
- **它不是代码扫描器。** 它不读你的 import 找未定义符号，只读依赖声明和安装命令。
- 遇到特殊格式，加一个解析器就行——每个大约 15 行。

## 和现有方案的区别

`skylos` 那类是完整的代码检查平台：8 组命令、Cloud 面板、VS Code 扩展。想要平台，它更合适。ghostdeps 只回答一个问题、只占一屏，而且它是唯一会去读 **Dockerfile 和 CI 里那行安装命令**的——而那正是 AI 写下包名的位置。

MIT 协议。
