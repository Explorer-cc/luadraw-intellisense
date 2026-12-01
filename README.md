# LuaDraw IntelliSense

简体中文 · [English](README.en.md)

为 Windows 桌面 VS Code 提供 LuaDraw 3.7 补全、英文悬停、签名帮助和静态诊断。只分析当前 `.tex` 里的 `luadraw` 和 `luadraw*` 代码，不执行 Lua／TeX，不修改包或扩展加载语句。

![VS Code 在 LaTeX 文档内显示 g:Dpolyline 的英文说明与调用签名](docs/images/dpolyline-hover.png)

## 使用

从源码试用时，在仓库根目录用 Node.js 22 运行 `npm ci` 和 `npm run build`。然后在 PowerShell 启动扩展开发宿主，无需安装插件：

```powershell
code --new-window --extensionDevelopmentPath="$PWD" .\tests\fixtures\editor.tex
```

如需安装，运行 `npm run package:vsix`，在 VS Code 中选择 **Extensions: Install from VSIX…**，打开生成的 `luadraw-intellisense-0.9.9.vsix`。在 LaTeX 或 TeX 语言模式下打开 `.tex` 文件：

```latex
\usepackage{luadraw}
\begin{luadraw*}{}
local g = luadraw.graph:new{window = {-2, 2, -2, 2}}
g:Dpolyline({0, 1, 2}, "red")
\end{luadraw*}
```

在 `g:` 后补全方法，接受候选后用 Tab 切换必填参数。还可在构造器和已核实的方法选项表里补全字段，查看默认值与枚举。扩展接口未加载时会标明条件，不会自动插入 `require`。在设置里搜索 `luadrawLsp` 可分别关闭六项能力。

- Error：Lua 语法错误。
- Warning：已核实的参数或选项错误、被忽略或无效果的输入。
- Information：能确定不存在的成员。

## 开发

用 Node.js 22 执行 `npm ci`，然后运行 `npm run release:check`。扩展构建用 `npm run build`，本地安装包用 `npm run package:vsix`。`npm run test:vscode` 在隔离的 VS Code 配置里运行；用 `VSCODE_EXECUTABLE` 指定桌面程序，用 `LATEX_WORKSHOP_PATH` 指定共存测试的扩展目录，用 `LUADRAW_VSIX` 指定待安装的包。

资料维护顺序：`npm run catalog:extract` → 复核 `catalog/curated/` → `npm run catalog:assemble` → `npm run catalog:validate`。归档从固定基线校验，后续可完全离线执行。不要手改生成目录。详见 [行为规格](SPEC.md)、[开发规范](AGENTS.md) 和 [第三方许可](NOTICE)。

## 许可证

本项目原创扩展代码采用 [MIT 许可证](LICENSE)。源自 LuaDraw 3.7 源码和手册的接口资料采用 LPPL 1.3c 或更高版本。其他第三方材料遵循各自的许可证，详见 [NOTICE](NOTICE)。
