# zitt-releases

zitt 管理端的发布产物仓库，由 CI 写入，请勿手工编辑。

每个版本一个 release `v<版本>`，资产：
- `ui-manifest.json`  当前版本指针（sha256 + 文件名），桌面壳 UI 热更新读它
- `ui-<版本>.tar.gz`  构建好的 SPA
- `zitt-gateway-admin Setup <版本>.exe`  Windows 桌面壳安装包（未签名，由 `desktop-publish` 在 Windows runner 上打）

`desktop/` 是桌面壳源文件（主仓 CI 每版推入），只用于打安装包；安装包本身不进 git。
