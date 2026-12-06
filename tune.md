# LuaDraw IntelliSense 0.2.0 代码审查与调优记录

本文保留 0.2.0 审查时的测量值、测试结果和未验证项，不是 1.0.0 的验收报告。当前版本的指标见[行为规格](SPEC.md#目录与验收)，实测结果按[发布流程](publish.md#3-打包并验收)留存。

当时只改了 `AGENTS.md`（新增“结构与命令”一节）和 `.prettierignore`（加 `luadraw-src-v3.7/`），未改源码。

评分方法借用 content-quality-auditor 的做法：每项带证据，未核实的项单独列为 Unknown，不按已知项重新折算总分。该 skill 的 80 项 CORE-EEAT 基准、`rubric-score.py` 和 schema 未取到，也不适用于代码，所以下表是自拟的 0–5 分，不是 CORE-EEAT 分数。

门禁状态：`npm run release:check` 已通过（问题 1 修复后复跑：`catalog:validate`、`typecheck`、`lint`、`format:check` 通过，`vitest` 3 个文件 29 个测试通过）。SPEC 要求的性能记录和 VSIX 安装验收未完成，所以不能标记为已验收。

## 环境

- CPU：AMD Ryzen 9 7940HX，Node v22.20.0。
- 工作区不是 git 仓库，没有做 diff 审查。
- 基准输出里的 `vscode` 字段为 `undefined`。

## 评分

| 维度                    | 分数 | 证据                                                                                                 |
| ----------------------- | ---- | ---------------------------------------------------------------------------------------------------- |
| 规范与约定（AGENTS.md） | 5    | 严格 TS、lint、分层规则通过；未发现显式 `any`、`@ts-ignore`、`as unknown as`、CRLF、TODO             |
| 引擎行为与测试          | 4    | `vitest` 3 个文件、29 个测试全部通过；扣 1 分是调用约束覆盖偏窄（见问题 8）                          |
| 性能                    | 4    | 5000 行补全、悬停、签名 p95 均低于 100 ms；诊断耗时没有工具覆盖，20000 行单块在 300 ms 以上          |
| 发布门禁与产物一致性    | 4    | `dist/`、VSIX、生成目录互相一致，目录可字节级重建；`release:check` 已通过；扣 1 分是 SPEC 验收未完成 |
| 可维护性                | 3    | 单文件偏大、模块级可变缓存、同一判断写了两处                                                         |
| 文档一致性              | 4    | README、SPEC、`package.json` 的六个设置项一致；缺指标记录，`engines` 下限未验证                      |

不给总分。以下项为 Unknown：

- `tests/vscode/*` 的真实编辑器测试未运行。
- VSIX 在 VS Code 1.119.0 隔离配置里的安装验收未做。
- 与 LaTeX Workshop 共存未验证。

按 AGENTS.md，在这些完成之前不能把构建成功写成 VSIX 已验收。

## 问题（按严重度）

### 1. 已解决：发布检查在 `format:check` 失败

- 原因：`luadraw-src-v3.7/README.md` 被 Prettier 检查到，`.prettierignore` 没有 `luadraw-src-v3.7/`。该目录按 AGENTS.md 只读，不应格式化。
- 处理：`.prettierignore` 增加 `luadraw-src-v3.7/`。
- 验证：复跑 `npm run release:check`，五步全部通过。

### 2. 诊断延迟由编辑器安装验收覆盖

- `tools/benchmark.ts` 测补全、悬停、签名和冷启动；`tests/vscode/performance.ts` 在真实编辑器里测从编辑到收到最新诊断的耗时，包括 300 ms 防抖。
- 一次性脚本在合成的 5000 行单块文档上测 `update + diagnostics`：p95 452 ms，中位数 379 ms，加 300 ms 防抖约 750 ms。样本 20 次，单机，合成文档，只能作参考，不是验收数据。
- 按 [SPEC](SPEC.md#目录与验收)，5,000 行文档的诊断优化目标为 1 秒，发布验收上限为每次 1.5 秒。安装验收报告记录机器、Node、VS Code 版本和每次编辑的实际耗时。

### 3. 性能实测

`npm run benchmark` 的结果：

| 场景            | 补全 p95 | 悬停 p95 | 签名 p95 |
| --------------- | -------- | -------- | -------- |
| 5000 行，1 块   | 78 ms    | 61 ms    | 84 ms    |
| 5000 行，40 块  | 5.9 ms   | 4.5 ms   | 5.6 ms   |
| 20000 行，1 块  | 311 ms   | 374 ms   | 343 ms   |
| 20000 行，80 块 | 9.2 ms   | 10.7 ms  | 10.1 ms  |

- 冷启动 283 ms。
- 5000 行单块距 100 ms 阈值约 16 ms。
- 20000 行只做了 4 次编辑，p95 等于最大值。
- 这些是引擎内数据，不含 VS Code 通信开销。

### 4. 重复判断，违反“相同含义只维护一处”

“三类诊断全关则不产出”在两处各判断一次：

- `src/engine/engine.ts:60-65`
- `src/vscode/documents.ts:203-211`

### 5. 每次按键都扫描整篇 TeX

- `onDidChangeTextDocument` 触发 `synchronize` 和 `engine.update`。构造 `Document` 时执行 `analyzeTex(整篇文本)`，即使文档里没有 luadraw 块。
- 纯文本段落实测：1 MB 约 21 ms，4 MB 约 83 ms。普通论文级文件影响很小，书籍级文件有可感知开销。严重度低。

### 6. 兼容性声明与验收版本不一致

- `package.json:10` 为 `engines.vscode: ^1.92.0`，SPEC 只在 1.119.0 验收。
- 1.92 到 1.118 之间没有验证证据。
- 建议：收紧 `engines`，或补验证。

### 7. 模块级可变缓存与文件体量

- `src/engine/semantic/analyze.ts:165-166` 的 `reads`、`summaries` 是模块级 `WeakMap`，以 `LocalFunction` 为键。
- 缓存命中会校验捕获值、形状和加载状态，审查中没发现过期结果。但引擎状态因此不全属于实例，改动时容易漏看。
- 文件行数：`analyze.ts` 1339、`syntax.ts` 891、`contracts.ts` 754、`queries.ts` 647。这是维护成本，不是缺陷。

### 8. 调用告警覆盖面窄（按设计）

- 1318 条目录条目中，只有 51 条 LuaDraw 条目带参数约束，154 条 Lua 标准库条目没有任何约束。
- 23 条标准库调用探测（如 `string.upper(true)`、`math.floor("3")`）没有产生告警，也没有误报。
- `graph:new{window="x"}` 和 `Dcartesian(math.sin, {nbdots="a"})` 同样不告警。目录里没有对应的已核实合同，所以无法判断该不该告警。
- 这符合“只有全部可能实现都确定拒绝才告警”。用户会发现不少明显错误不被提示。

## 未发现问题的项

- `tsc --noEmit`、`eslint .`、`catalog:validate` 通过。
- `eslint.config.mjs` 用 `no-restricted-imports` 强制 engine 与 vscode 分层。
- `dist/extension.js` 与重新打包结果的 SHA-256 一致。
- VSIX 内的 `extension.js`、`api-catalog.json`、`package.json` 与 `dist/` 一致，`src/generated/api-catalog.json` 与 `dist/api-catalog.json` 一致。VSIX 没有过期。
- README、SPEC 与 `package.json` 的六个设置项一致。

## 审查时的处理建议

1. 已完成：`.prettierignore` 加 `luadraw-src-v3.7/`，`release:check` 通过。
2. 记录诊断发布耗时。当时建议在 `benchmark.ts` 增加计时；现由真实编辑器测试测量，见问题 2，不再作为引擎基准的待办。
3. 在 VS Code 1.119.0 隔离配置里安装 VSIX，与 LaTeX Workshop 共存，按 SPEC 验收。
4. 决定 `engines.vscode` 下限。
5. 合并问题 4 的重复判断。
