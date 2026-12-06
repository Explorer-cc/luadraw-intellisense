# LuaDraw IntelliSense

[English](README.md) · 简体中文

为 Windows 桌面 VS Code 提供 LuaDraw 3.7 补全、英文悬停、签名帮助和静态诊断。只分析当前文档里的 `luadraw` 和 `luadraw*` 环境，不执行 Lua 或 TeX，不扫描其他文件，也不修改包或扩展加载语句。

![VS Code 在 LaTeX 文档内显示 g:Dpolyline 的英文说明与调用签名](docs/images/dpolyline-hover.png)

## 使用

从源码试用时，在仓库根目录用 Node.js 22 运行 `npm ci` 和 `npm run build`。然后在 PowerShell 启动扩展开发宿主，无需安装插件：

```powershell
code --new-window --extensionDevelopmentPath="$PWD" .\tests\fixtures\editor.tex
```

如需安装，运行 `npm run package:vsix`，在 VS Code 中选择 **Extensions: Install from VSIX…**，打开生成的 `.vsix` 文件。

打开本地 `.tex` 文件，或新建一个文档，不必保存。将语言模式设为 LaTeX 或 TeX，输入：

```latex
\usepackage{luadraw}
\begin{luadraw*}{}
local g = luadraw.graph:new{window = {-2, 2, -2, 2}}
g:Dpolyline({0, 1, 2}, "red")
\end{luadraw*}
```

输入 `g:` 查看方法，接受补全后用 Tab 切换必填参数。将鼠标悬停在 `Dpolyline` 上可查看两种调用形式。在支持的选项表里可以补全字段和值，悬停时可查看字段说明和默认值。需要额外加载模块的接口会标明条件。输入 `require("luadraw_` 可以补全模块名，但扩展不会替你插入 `require` 语句。

在设置里搜索 `luadrawLsp`，可分别开关补全、悬停和签名帮助。诊断也有三个独立开关；要关闭全部诊断，需同时关闭以下三项：

- `diagnosticsEnabled`：只控制 Lua 语法错误（Error），不是总开关。
- `memberDiagnostics`：成员确定不存在时给出信息提示；调用扩展独有的方法却未声明模块时，在方法名处报错并指出缺哪个模块。当前文档任一 LuaDraw 环境里的字面量 `require` 都算声明，不分先后或条件，已知间接依赖也算。有核心实现的方法不要求加载扩展。
- `callDiagnostics`：对已核实的参数或选项误用给出警告（Warning），包括被忽略或没有效果的输入。

## 开发

用 Node.js 22 执行 `npm ci`，然后运行 `npm run release:check`。扩展构建用 `npm run build`，本地安装包用 `npm run package:vsix`。`npm run test:vscode` 在隔离的 VS Code 配置里运行；用 `VSCODE_EXECUTABLE` 指定桌面程序，用 `LATEX_WORKSHOP_PATH` 指定共存测试的扩展目录，用 `LUADRAW_VSIX` 指定待安装的包。

资料维护顺序：`npm run catalog:extract` → 复核 `catalog/curated/` → `npm run catalog:assemble` → `npm run catalog:validate`。归档从固定基线校验，后续可完全离线执行。不要手改生成目录。详见 [行为规格](SPEC.md)、[开发规范](AGENTS.md) 和 [第三方许可](NOTICE)。

## 许可证

本项目原创扩展代码采用 [MIT 许可证](LICENSE)。源自 LuaDraw 3.7 源码和手册的接口资料采用 LPPL 1.3c 或更高版本。其他第三方材料遵循各自的许可证，详见 [NOTICE](NOTICE)。
