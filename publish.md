# 发布到 VS Code Marketplace

推荐[推送版本标签，让 GitHub Actions 发布](#5-用-github-actions-发布)，也可以[手动上传](#4-上传并确认上架)。两种方式都先验收 VSIX，再上传同一个文件。普通分支推送和本地打包不会上架。

## 1. 注册发布者（仅首次）

用 Microsoft 账号登录 [Marketplace 发布者管理页](https://marketplace.visualstudio.com/manage)，选择 **Create publisher**。显示名称用于商店展示；Publisher ID 必须唯一，创建后不能修改。GitHub 用户名不会自动保留同名 ID。

## 2. 准备项目

- **扩展标识：** 本项目的 Publisher ID 是 `explorerqwq`，扩展名是 `luadraw-intellisense`。[编辑器测试](tests/vscode/harness.ts) 使用完整标识 `explorerqwq.luadraw-intellisense` 查找安装后的扩展。
- **商店介绍：** [`package.json`](package.json) 已指定 [GitHub 仓库](https://github.com/Explorer-cc/luadraw-intellisense)。打包时保留默认的相对链接转换；两份 README 和截图需在 GitHub 默认分支上可访问。
- **版本：** 上架更新时使用高于商店当前版本的版本号，并同步锁文件和[变更记录](CHANGELOG.md)。
- **许可：** 保留 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。原创扩展代码采用 MIT；源自 LuaDraw 的接口资料采用 LPPL 1.3c 或更高版本，其他第三方资料保留各自许可。

## 3. 打包并验收

在仓库根目录用 Node.js 22 执行：

```powershell
npm ci
npm run benchmark
npm run package:vsix
```

保存发版提交的基准输出。若 `npm run benchmark` 退出码非零，停止发布。这一步测的是引擎冷启动和查询耗时，不包括编辑器开销；`release:check` 和标签发布工作流都不会代跑。

`package:vsix` 会通过 `vscode:prepublish` 先运行 `release:check` 和构建，再生成 `luadraw-intellisense-<版本>.vsix`。不要上传改 Publisher ID 之前生成的旧包，即使文件名相同。

按[行为规格中的验收要求](SPEC.md#目录与验收)，在隔离的 VS Code 配置中安装新包，与 LaTeX Workshop 一起测试。若使用项目的 `npm run test:vscode`，将 `LUADRAW_VSIX` 指向刚打好的文件，`LATEX_WORKSHOP_PATH` 指向已安装的 LaTeX Workshop 扩展目录；不设 `LUADRAW_VSIX` 测到的是开发版本，而不是准备上传的安装包。

定义跳转要用真正的 `kpsewhich`。手工验收时，运行 `Get-FileHash (kpsewhich luadraw_hyperbolicg.lua)`，把 SHA-256 与 `catalog/baseline.json` 中 `files/extensions/luadraw_hyperbolicg.lua` 的记录对照；仅找到同名文件不能证明版本。CI 使用已校验的归档作为临时 TeX 搜索路径，不依赖镜像当前分发的 LuaDraw 版本。

将 `LUADRAW_TEST_REPORT` 设为可写的 JSON 文件路径，再运行编辑器测试，可保存安装模式、CPU、Node 和 VS Code 版本、用例结果及每次诊断发布耗时。测试覆盖补全与 Tab 占位、悬停、签名、三档诊断和关闭重开，但不测三项交互在编辑器内的 p95；这部分须按规格另行测量并保存结果。

检查商店详情页是否默认显示英文、截图能否加载、顶部的“简体中文”链接能否打开中文版。若修改了代码、清单或文档，重新打包并验收，不要沿用旧包的结果。

## 4. 上传并确认上架

1. 打开[发布者管理页](https://marketplace.visualstudio.com/manage)，选中第 1 步创建的发布者。
2. 首发选择 **New extension → Visual Studio Code**，上传第 3 步验收通过的 VSIX。后续更新进入已有扩展，上传新版本，不要另建条目。
3. 等待 Marketplace 校验和扫描。上架后在 VS Code 扩展面板搜索 `@id:发布者ID.luadraw-intellisense`，核对发布者、版本、截图和文档链接，再从商店安装并验证 `g:Dpolyline` 悬停。

手动网页上传不需要配置 GitHub Actions 或发布令牌。

## 5. 用 GitHub Actions 发布

**一次性设置**

1. 将[发布工作流](.github/workflows/publish.yml)和配套依赖改动合入默认分支。在仓库的 **Settings → Environments** 创建 `production`，限制为仅默认分支可部署。若需要发布前再确认，可配置审批人。限制谁能创建或移动发布标签，发布时只选已审查的提交。
2. 在 [Marketplace 发布者后台](https://marketplace.visualstudio.com/manage)进入 `explorerqwq`，选择 **Trusted Publishing → Create**。策略名称自定，Repository owner 填 `Explorer-cc`，Repository 填 `luadraw-intellisense`，Workflow 填 `publish.yml`，Environment 填 `production`。这项授权使用 OIDC，不需要 PAT 或 GitHub Secret。详见[微软发布指南](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing)。

**每次发布**

1. 确认新版本尚未上架，按第 2 节同步版本和变更记录，将发版提交推送到 `main`。推标签前，在该提交上运行 `npm run benchmark`，确认通过并保存输出；按第 3 节留存真实编辑器的交互延迟记录。不要用旧版本的结果或工作流里的诊断耗时代替。
2. 给该提交创建并推送新的 `v主版本.次版本.修订号` 标签。例如下面的命令只适用于 `HEAD` 已在 `main` 上且 `package.json` 版本为 `1.0.1` 的情况：

   ```console
   git tag -a v1.0.1 -m "LuaDraw IntelliSense 1.0.1"
   git push origin v1.0.1
   ```

   **推送新标签就是发布确认**，不用再点 **Run workflow**。[标签工作流](.github/workflows/release-tag.yml) 会在 `main` 上启动 `Publish extension`，所以 `production` 环境仍只允许 `main`，不必放行标签或另配令牌。更改、删除标签不触发自动发布。对于已有但尚未发布的标签，仍可在 `main` 上手动运行 `Publish extension` 并填写标签。

3. 在 Actions 运行页查看 `accept`：它检出标签，在 Windows 上执行发布检查并打包，用 VS Code `1.119.0` 和 LaTeX Workshop `10.20.0` 安装测试。版本不匹配、打包或测试失败均不会发布。可从运行页下载 `accepted-vsix` 核对实物；编辑器测试结果在 `Test installed VSIX` 日志中。
4. `publish` 使用默认分支工作流的发布工具，下载本次验收的文件并核对 SHA-256，匹配后才上传。只有这个任务能申请发布凭证。如果启用了环境审批，在此处批准。不要把这条工作流当作试运行：成功会真正上架。完成后按第 4 节核对商店页面。
