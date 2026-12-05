# 发布到 VS Code Marketplace

首次发布建议手动上传：先用最终的 VSIX 做安装验收，再把**同一个文件**上传到商店。推送 GitHub、运行发布检查或在本地打包，都不会自动上架。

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

手动网页上传不需要配置 GitHub Actions 或发布令牌。后续若改用自动发布，参阅微软的[扩展发布指南](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)和 [GitHub Actions Trusted Publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing)。
