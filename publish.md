# 发布到 VS Code Marketplace

可以[手动上传](#4-上传并确认上架)，也可以[手动触发 GitHub Actions](#5-用-github-actions-发布)。两种方式都先验收 VSIX，再上传同一个文件。普通推送、创建标签和本地打包都不会自动上架。

## 1. 注册发布者（仅首次）

用 Microsoft 账号登录 [Marketplace 发布者管理页](https://marketplace.visualstudio.com/manage)，选择 **Create publisher**。显示名称用于商店展示；Publisher ID 必须唯一，创建后不能修改。GitHub 用户名不会自动保留同名 ID。

## 2. 准备项目

- **扩展标识：** 本项目的 Publisher ID 是 `explorerqwq`，扩展名是 `luadraw-intellisense`。[编辑器测试](tests/vscode/harness.ts) 使用完整标识 `explorerqwq.luadraw-intellisense` 查找安装后的扩展。
- **商店介绍：** [`package.json`](package.json) 已指定 [GitHub 仓库](https://github.com/Explorer-cc/luadraw-intellisense)。打包时保留默认的相对链接转换；两份 README 和截图需在 GitHub 默认分支上可访问。
- **版本：** 首发可以使用 `0.9.9`，不要求从 `1.0.0` 开始。`0.x` 不等于 Marketplace 预发布渠道。后续上架更新时使用更高版本，并同步锁文件和[变更记录](CHANGELOG.md)。
- **许可：** 保留 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。原创扩展代码采用 MIT；源自 LuaDraw 的接口资料采用 LPPL 1.3c 或更高版本，其他第三方资料保留各自许可。

## 3. 打包并验收

在仓库根目录用 Node.js 22 执行：

```powershell
npm ci
npm run package:vsix
```

`package:vsix` 会通过 `vscode:prepublish` 先运行 `release:check` 和构建，再生成 `luadraw-intellisense-<版本>.vsix`。不要上传改 Publisher ID 之前生成的旧包，即使文件名相同。

按[行为规格中的验收要求](SPEC.md#目录与验收)，在隔离的 VS Code 配置中安装新包，与 LaTeX Workshop 一起测试。若使用项目的 `npm run test:vscode`，将 `LUADRAW_VSIX` 指向刚打好的文件，`LATEX_WORKSHOP_PATH` 指向已安装的 LaTeX Workshop 扩展目录；不设 `LUADRAW_VSIX` 测到的是开发版本，而不是准备上传的安装包。

确认补全与 Tab 占位、悬停、签名提示、三档诊断和文档关闭重开均符合规格，记录性能验收结果。检查扩展详情页的截图和英文 README 链接。若修改了代码、清单或文档，重新打包并验收，不要沿用旧包的结果。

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

1. 确认版本尚未上架，按第 2 节同步版本和变更记录，再为该提交创建并推送 `v<版本>` 标签。例如 `v0.9.10` 必须指向 `package.json` 版本为 `0.9.10` 的提交。
2. 在 **Actions → Publish extension → Run workflow** 中选择**默认分支**运行工作流，在 `tag` 输入框中填写已有标签。也可以在仓库目录用 GitHub CLI 触发：

   ```console
   gh workflow run publish.yml -f tag=v0.9.10
   ```

3. 在 Actions 运行页查看 `accept`：它检出标签，在 Windows 上执行发布检查并打包，用 VS Code `1.119.0` 和 LaTeX Workshop `10.20.0` 安装测试。版本不匹配、打包或测试失败均不会发布。可从运行页下载 `accepted-vsix` 核对实物；编辑器测试结果在 `Test installed VSIX` 日志中。
4. `publish` 使用默认分支工作流的发布工具，下载本次验收的文件并核对 SHA-256，匹配后才上传。只有这个任务能申请发布凭证。如果启用了环境审批，在此处批准。不要把这条工作流当作试运行：成功会真正上架。完成后按第 4 节核对商店页面。
