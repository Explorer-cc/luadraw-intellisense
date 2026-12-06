# 开发规范

- 只修改本项目。三个 Ref 和旁边的 LuaDraw 3.7 源码均只读；资料证据引用已归档的原始字节，不引用开发机路径。
- 用单个 npm 锁文件；安装用 `npm ci`。保留 TypeScript 严格模式、联合类型穷尽处理、两空格、双引号、分号和 LF。代码标识、注释、诊断与接口说明用英文，开发文档用中文。
- 禁止显式 `any`、`@ts-ignore` 和双重断言。外部值用 `unknown` 收窄；第三方上游确有类型缺口时，只能在专用适配入口加一次有说明的断言。
- `src/engine/` 与 `catalog/schema.ts` 不导入 VS Code、Node、LSP、工具或宿主适配模块。Provider 只使用引擎公开入口和结果类型；接口目录只从发布目录读取，不读维护稿、归档或生成器。定义跳转只在宿主中定位本机已安装的 LuaDraw 源码。不要引入工作区扫描、LSP、插件框架或重导出层。
- 补全、悬停、签名、诊断和定义跳转共享文档快照和语义结果。位置一律使用 UTF-16 左闭右开区间；恢复合成的字符不出现在结果范围中。相同含义只维护一处。
- 无法证明的值记为 unknown。只有全部可能实现都确定拒绝时才给调用告警；未核实的资料只可在维护稿中出现。核实证据必须覆盖实际执行行为，不能用旧版本说明或参数名称代替。
- 先完成行为，再通过公开接口验证缺陷和边界。不要测试源码文字、私有方法或无用户可见后果的实现。未经真实编辑器安装验证，不把构建成功写成 VSIX 已验收。
- 发布前运行 `npm run release:check`，并按 [SPEC.md](SPEC.md) 验收性能和实际安装包。生成目录漂移应使校验失败，发布脚本不得自动修复。

## 结构与命令

- `src/engine/` 是语义引擎（TeX 嵌入扫描、Lua 解析、语义分析和编辑查询）；`src/vscode/` 是文档会话、Provider 和本机定义定位；`catalog/` 放模式、维护稿和固定来源；`src/generated/` 是生成目录，不手改；`tools/` 放目录流水线、基准和 VS Code 测试运行器；`tests/` 放引擎、目录和宿主测试。
- `npm run release:check` 依次运行 `catalog:validate`、`typecheck`、`lint`、`format:check`、`test`。`npm run benchmark` 输出性能指标，`npm run test:vscode` 运行真实编辑器测试，`npm run package:vsix` 生成安装包。
- 只读目录（`luadraw-src-v3.7/` 和三个 Ref）不得被格式化、修复或被运行时读取。ESLint 和 Prettier 都必须排除它们，不能为通过检查去改动它们。
