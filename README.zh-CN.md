# LuaDraw IntelliSense

[English](README.md) · 简体中文

为 Windows 桌面 VS Code 提供 LuaDraw 3.8 补全、英文悬停、签名帮助、静态诊断和方法定义跳转。只分析当前文档里的 `luadraw` 和 `luadraw*` 环境，不执行 Lua 或 TeX，不扫描工作区，也不修改加载语句。

![VS Code 在 LaTeX 文档内显示 g:Dpolyline 的英文说明与调用签名](docs/images/dpolyline-hover.png)

3.8 接口目录新增双曲几何模块 `luadraw_hyperbolicg` 和球棍分子模型模块 `luadraw_mol`。加载 `require "luadraw_hyperbolicg"` 后，可以在图对象上调用 `g:Dhg_line(A, B)`。绘制分子时，先用 `\usepackage[3d]{luadraw}` 启用三维支持，再加载 `luadraw_mol`，即可在三维图对象上调用 `g:newMol(R, r)`。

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

输入 `g:` 查看方法，接受补全后用 Tab 切换必填参数。将鼠标悬停在 `Dpolyline` 上可查看两种调用形式。多个方法共用选项时，每个方法的悬停都会显示整张已核实的表，包括默认值、取值规则和嵌套表。例如，`Dcartesian` 会直接列出装饰扩展处理绘图时 `options.draw_options` 接受的字段。不同绘图分支的选项表会分开显示，并标明适用条件。路径指令、Lua 格式码等共用规则也可直接查看。在选项表内可以补全字段和值，悬停在字段名上可查看说明。需要额外加载模块的接口会标明条件。输入 `require("luadraw_` 可以补全模块名，但扩展不会替你插入 `require` 语句。

在 `Dpolyline` 上按 **F12** 或 **Ctrl+单击**，可跳到本机 LuaDraw 源码里的方法声明。`require "luadraw_decorations"` 之前跳到核心方法，加载之后跳到扩展方法；如果加载取决于未知条件，VS Code 会列出两个可能的定义。跳转需要受信任的工作区、`PATH` 中的 `kpsewhich`，以及本地 `.lua` 文件中对应的声明。悬停等其他功能不受这些条件限制。

`kpsewhich` 程序和 Lua 源文件都必须位于所有已打开的工作区文件夹之外。如果 TeX 文档已保存，还会排除文档所在目录及其子目录。即使在终端用 `kpsewhich` 找到了文件，插件也不会跳到这些目录中。

如果本地函数给形参赋值 `graph.Dhg_line = draw`，用 `g` 调用后，编辑器按直接写 `g.Dhg_line = draw` 处理。通过 `g` 的别名读取也是如此；F12 不会跳到 `draw`。如果只能确定函数可能改写 `Dhg_line`，随后调用 `g:Dhg_line(...)` 时不会报缺少扩展。其他方法和其他绘图对象仍照常检查。

在设置里搜索 `luadrawLsp`，可分别开关补全、悬停和签名帮助。诊断也有三个独立开关；要关闭全部诊断，需同时关闭以下三项：

- `diagnosticsEnabled`：只控制 Lua 语法错误（Error），不是总开关。
- `memberDiagnostics`：成员确定不存在时给出信息提示。调用扩展独有的方法时，全文未声明模块就提示添加 `require`；能确定加载太晚时，提示把加载语句移到调用前。字面量 `require` 及其已知无条件依赖都算声明，但声明不等于模块已在此处生效。
- `callDiagnostics`：对已核实的参数或选项误用给出警告（Warning），包括被忽略或没有效果的输入。

## 开发

用 Node.js 22 执行 `npm ci`，然后运行 `npm run release:check`。扩展构建用 `npm run build`，本地安装包用 `npm run package:vsix`。`npm run test:vscode` 在隔离的 VS Code 配置里运行；用 `VSCODE_EXECUTABLE` 指定桌面程序，用 `LATEX_WORKSHOP_PATH` 指定共存测试的扩展目录，用 `LUADRAW_VSIX` 指定待安装的包。

资料维护顺序：`npm run catalog:extract` → 复核 `catalog/curated/` → `npm run catalog:assemble` → `npm run catalog:validate`。归档从固定基线校验，后续可完全离线执行。不要手改生成目录。详见 [行为规格](SPEC.md)、[开发规范](AGENTS.md) 和 [第三方许可](NOTICE)。

## 许可证

本项目原创扩展代码采用 [MIT 许可证](LICENSE)。源自 LuaDraw 3.8 源码和手册的接口资料采用 LPPL 1.3c 或更高版本。其他第三方材料遵循各自的许可证，详见 [NOTICE](NOTICE)。
