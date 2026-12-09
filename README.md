# LuaDraw IntelliSense

English · [简体中文](README.zh-CN.md)

LuaDraw 3.8 editing support for VS Code on Windows: completion, English hover documentation, signature help, diagnostics, and Go to Definition for methods. The extension analyzes only `luadraw` and `luadraw*` environments in the current TeX document. It never runs Lua or TeX, scans the workspace, or inserts imports.

![VS Code showing the documentation and call signature for g:Dpolyline in a LaTeX document](docs/images/dpolyline-hover.png)

The 3.8 catalog includes `luadraw_hyperbolicg` (hyperbolic geometry) and `luadraw_mol` (ball-and-stick molecules). `require "luadraw_hyperbolicg"` enables `g:Dhg_line(A, B)` on a graph. For molecules, use `\usepackage[3d]{luadraw}`, load `luadraw_mol`, and call `g:newMol(R, r)` on a 3D graph.

## Try it

With Node.js 22, run `npm ci` and `npm run build` at the repository root. To try the extension without installing it, open an Extension Development Host from PowerShell:

```powershell
code --new-window --extensionDevelopmentPath="$PWD" .\tests\fixtures\editor.tex
```

To install it instead, run `npm run package:vsix`, then choose **Extensions: Install from VSIX…** in VS Code and select the generated `.vsix` file.

Open a local `.tex` file or start a new, unsaved document. Set the language mode to LaTeX or TeX and try:

```latex
\usepackage{luadraw}
\begin{luadraw*}{}
local g = luadraw.graph:new{window = {-2, 2, -2, 2}}
g:Dpolyline({0, 1, 2}, "red")
\end{luadraw*}
```

Type `g:` to list methods, accept a completion, and press Tab to move between required arguments. Hover over `Dpolyline` to see both calling forms. Every method or function that shares an option table shows the complete verified table in its own hover, including defaults, value rules, and nested tables. For example, `Dcartesian` includes the fields accepted by `options.draw_options` when the decorations extension handles the drawing. Other drawing branches show their own tables and conditions. Shared rules, such as path commands and Lua format codes, also appear in the same hover. Inside an option table, completion suggests fields and values, and hovering over a key shows that field's documentation. APIs that require another module are labeled. Type `require("luadraw_` to see matching module names; the extension never adds a `require` statement for you.

Press **F12** or **Ctrl+click** on `Dpolyline` to open its declaration in your installed LuaDraw source. Before `require "luadraw_decorations"` the target is the core method; after the load it is the extension method. If either implementation can run after a conditional load, VS Code offers both. Navigation requires a trusted workspace, `kpsewhich` on `PATH`, and a matching local declaration. Hover and the other editing features do not need them.

Both the `kpsewhich` executable and the Lua source must be outside every open workspace folder. For a saved TeX document, neither may be in or below the document’s directory. A matching file reported by `kpsewhich` in one of these locations is not a navigation target.

If a local helper sets `graph.Dhg_line = draw` and you call it with `g`, the editor treats the result like `g.Dhg_line = draw`, including through aliases of `g`. F12 does not jump to `draw`. If the helper might replace `Dhg_line` but the replacement is not certain, a subsequent `g:Dhg_line(...)` does not report a missing extension. Other methods and other graphs are still checked.

Search for `luadrawLsp` in Settings to configure completion, hover, and signature help independently. Diagnostics have three separate switches; turn off all three to disable diagnostics:

- `diagnosticsEnabled` — Lua syntax errors only. This is not a master switch.
- `memberDiagnostics` — information about unknown members on known receivers. An extension-only method call is an error if no LuaDraw block declares its module, or if the extension is provably loaded too late. The first case suggests adding a `require`; the second suggests moving it. Literal `require` calls and their known unconditional dependencies count as declarations, but merely declaring a module does not activate its methods.
- `callDiagnostics` — warnings about verified argument or option misuse, including inputs that are ignored or have no effect.

## Development

- `npm run release:check` validates the catalog and runs type, lint, formatting, and unit checks.
- `npm run test:vscode` runs editor tests in an isolated profile. Set `VSCODE_EXECUTABLE` to select a VS Code executable, `LATEX_WORKSHOP_PATH` to test alongside LaTeX Workshop, or `LUADRAW_VSIX` to test an installed package instead of the development extension.
- To update the API catalog, run `npm run catalog:extract`, review `catalog/curated/`, then run `npm run catalog:assemble` and `npm run catalog:validate`. The inputs are archived for offline use; do not edit generated files by hand.

See the [behavior specification](SPEC.md) and [development guidelines](AGENTS.md) (in Chinese).

## License

The original extension code is [MIT-licensed](LICENSE). Interface documentation derived from the LuaDraw sources and manual retains the LPPL 1.3c or later license. See [NOTICE](NOTICE) for third-party materials and their licenses.
