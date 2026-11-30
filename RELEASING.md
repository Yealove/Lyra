# 发布流程

发布 = 打 `v*` 标签并推送。`.github/workflows/release.yml` 在三平台并行构建安装包，自动创建 **draft** Release 并上传产物；构建全绿后用 `gh` 补 Release Notes 并转正式版。

## 0. 前置

- `gh` 已登录且有 `repo` 权限：`gh auth status`
- 工作区干净、`main` 已推送：`git status --short`、`git log --oneline origin/main..HEAD`
- 发布用的机器只需 Git 与 `gh`，本地不需要能构建
- 自动更新签名密钥可用：仓库 secret `TAURI_SIGNING_PRIVATE_KEY`（`gh secret list` 能看到），本机备份 `~/.tauri/lyra-updater.key` 且**不要丢**（见第 8 节）

## 1. 改版本号

唯一来源是 `src-tauri/tauri.conf.json` 的 `version`：

```bash
grep '"version"' src-tauri/tauri.conf.json
```

`src-tauri/Cargo.toml` 的 `0.1.0` 不参与安装包版本（`mainBinaryName=lyra`、`productName=好好听歌`），不要改。

版本号只涨不回落；已经发布过的号不复用，修 bug 发 `x.y.(z+1)`。

提交并推送：

```bash
git add src-tauri/tauri.conf.json
git commit -m "chore: release vX.Y.Z"
git push origin main
```

## 2. 打标签并推送

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
```

- 只有 `v*` 标签推送会创建 Release；`gh workflow run Release`（`workflow_dispatch`）**只构建、不建 Release**，不能用来补发。
- 标签是轻量标签（不加 `-a`），与前几个版本一致。

## 3. 等构建

`prepare` 先建草稿 Release，然后 4 个 build job 并行上传，约 10 分钟：

| job | 产物 |
|---|---|
| macOS `aarch64-apple-darwin` | `.dmg` + `.app.tar.gz` |
| macOS `x86_64-apple-darwin` | `.dmg` + `.app.tar.gz` |
| Ubuntu 22.04 | `.AppImage` / `.deb` / `.rpm` |
| Windows | `_setup.exe`（NSIS）+ `.msi` |

```bash
gh run list --workflow Release --limit 1
gh run watch
```

失败排查：`gh run view <run-id> --log-failed`；只是偶发失败用 `gh run rerun <run-id> --failed`，改代码则走第 7 节重发。

## 4. 校验产物

`prepare` job 在构建**开始前**建好 draft Release，此时资产仍在上传。**必须等 4 个 job 全绿**，再确认资产齐全：

```bash
gh release view vX.Y.Z --json assets -q '.assets[].name' | sort
```

期望（版本号替换为本次）：

```
Lyra_X.Y.Z_aarch64.app.tar.gz
Lyra_X.Y.Z_aarch64.dmg
Lyra_X.Y.Z_amd64.AppImage
Lyra_X.Y.Z_amd64.deb
Lyra_X.Y.Z_x64.app.tar.gz
Lyra_X.Y.Z_x64.dmg
Lyra_X.Y.Z_x64.msi
Lyra_X.Y.Z_x64_setup.exe
Lyra_X.Y.Z_x86_64.rpm
```

自动更新相关（从带 updater 的版本起）：每个可更新安装包一个 `.sig`——7 个（两个 `.app.tar.gz`、`_setup.exe`、`.msi`、`.AppImage`、`.deb`、`.rpm`；`.dmg` 不签），外加更新清单 `latest.json`，合计 **17 个**（v0.3.0 实测）。`.sig` 命名跟随安装包。**缺 `latest.json` 或 `.sig` 就是签名密钥没生效——自动更新全失效，必须停下来查，不能发布。**

若 `gh api 'repos/OWNER/REPO/releases?per_page=5'` 看到**两个同 tag 的草稿**（v0.2.0 踩过，资产被劈成 4+5）：4 个 build job 同一秒"找不到就建"的竞态，已由 `prepare` job 消除。补救：从少资产的那个草稿逐个下载缺的文件（`gh api repos/OWNER/REPO/releases/assets/<id> -H "Accept: application/octet-stream" > 文件`），`gh api -X DELETE repos/OWNER/REPO/releases/<id>` 删掉它，再 `gh release upload <tag> <文件>` 传到保留的草稿，最后核对全部资产（安装包 + `.sig` + `latest.json`）。

资产名由 workflow 的 `assetNamePattern: 'Lyra_[version]_[arch][_setup][ext]'` 强制 ASCII——`productName` 是中文，GitHub 会剥离非 ASCII 前缀（v0.1.1 / v0.1.4 踩过）。改这个名字前先确认 tauri-action 版本：`@v0` 用 `assetNamePattern`，dev 分支改名成 `releaseAssetNamePattern`。

## 5. 写 Notes 并发布

标题由 workflow 固定为 `好好听歌 vX.Y.Z`，不用改。Notes 四段式：`## 更新内容` → `## 下载` → `## 安装说明（安装包未签名）`。安装说明是固定段落（macOS 右键打开 / `xattr` 解除隔离、Windows SmartScreen），每版照抄，只改文件名里的版本号。

```bash
cat > /tmp/lyra-X.Y.Z.md <<'EOF'
## 更新内容

**新增**
- ...

**改进**
- ...

**修复**
- ...

## 下载

| 平台 | 文件 |
|------|------|
| macOS Apple Silicon | `Lyra_X.Y.Z_aarch64.dmg` |
| macOS Intel | `Lyra_X.Y.Z_x64.dmg` |
| Windows | `Lyra_X.Y.Z_x64_setup.exe`（推荐）或 `Lyra_X.Y.Z_x64.msi` |
| Linux | `Lyra_X.Y.Z_amd64.AppImage` / `.deb` / `.rpm` |

## 安装说明（安装包未签名）

安装包没有 Apple / Microsoft 代码签名，首次安装会被系统拦一下，属正常现象。

### macOS

1. 打开 `.dmg`，把「好好听歌」拖进「应用程序」。
2. 首次启动若提示"无法打开，因为无法验证开发者"：右键（或按住 Control 点击）应用 → 打开 → 再确认「打开」；也可以到 系统设置 → 隐私与安全性 → 仍要打开。
3. 若提示 **「已损坏，无法打开。你应该将它移到废纸篓」**：这是未签名应用被加了隔离标记（quarantine）的常见表现，不是文件真的损坏。先退出应用，在终端执行（需要管理员密码；路径按实际安装位置修改，中文和空格必须加引号）：

```bash
# 只删隔离标记
sudo xattr -r -d com.apple.quarantine "/Applications/好好听歌.app"
# 仍报损坏就清掉全部扩展属性
sudo xattr -cr "/Applications/好好听歌.app"
```

4. 执行后仍报损坏：重新下载安装包（下载中断会得到不完整文件），并确认架构——Apple Silicon 用 `aarch64.dmg`，Intel 用 `x64.dmg`（Intel 版在 Apple Silicon 上依赖 Rosetta，优先用 aarch64）。

### Windows

1. 运行 `Lyra_X.Y.Z_x64_setup.exe`（推荐）或 `.msi`；出现用户账户控制（UAC）提示选「是」。
2. 出现「Windows 已保护你的电脑」（SmartScreen）：点「更多信息」→「仍要运行」。
3. 若没有「仍要运行」按钮（被直接拦下）：右键安装包 → 属性 → 勾选「解除锁定」→ 确定，再运行。

> 以上都是系统对未签名程序的提示，不影响应用内容。应用内更新的安装包另有 minisign 签名校验，下载损坏或被篡改会直接拒绝安装。
EOF

gh release edit vX.Y.Z --notes-file /tmp/lyra-X.Y.Z.md --draft=false --latest
```

写 Notes 的取舍：

- 面向用户，不写内部实现（文件名、函数名、commit 原文）。合并同类项，去掉纯重构/诊断。
- 需要用户操作或数据迁移的（库结构升级、配置重置、旧版不兼容）单独一段引用块说明，并写清"自动迁移、无需手动操作"。
- `--latest` 显式标记 latest：应用内 `releases/latest` 更新检测靠它。

## 6. 发布后自检

```bash
gh release view vX.Y.Z --json name,isDraft,isPrerelease,assets \
  -q '{name,isDraft,isPrerelease,n:(.assets|length)}'
```

期望 `isDraft=false`、`isPrerelease=false`，资产数 17 且含 `latest.json`；`gh release list` 里该版本为 `Latest`（`--latest` 决定 `releases/latest/download/latest.json` 指向哪一版，自动更新全靠它）。

安装包验证（可选，只在一台机器上抽测）：安装后「关于」显示新版本，曲库正常打开（数据库迁移成功、无报错弹窗）。

## 7. 重发 / 撤回

构建产物有问题且未发布：

```bash
git tag -d vX.Y.Z
git push origin :refs/tags/vX.Y.Z
# 修代码 → 重新打同一个标签 → 推送
```

已发布但需要下架：

```bash
gh release edit vX.Y.Z --draft      # 转回 draft，用户看不到
gh release delete vX.Y.Z            # 彻底删除（标签保留）
```

不要把已发布的标签指到新提交（`git tag -f` + 强推）：老用户缓存与更新检测会撞车。修 bug 就发下一个补丁版本。

## 8. 自动更新与签名密钥

应用内更新走 `tauri-plugin-updater`：客户端读 `https://github.com/Yealove/Lyra/releases/latest/download/latest.json`，下载对应平台的包，用内置公钥验 minisign 签名后安装并重启（设置 → 关于「检查更新」→「下载并安装」）。

- **公钥**：`src-tauri/tauri.conf.json` → `plugins.updater.pubkey`（minisign 公钥原文）。
- **私钥**：本机 `~/.tauri/lyra-updater.key`（无密码）+ 仓库 secret `TAURI_SIGNING_PRIVATE_KEY`。私钥丢失 = 已装用户再也收不到自动更新，只能让所有用户手动装一次新版本，所以务必离线备份。
- **只在 CI 签**：`src-tauri/tauri.updater.conf.json` 开 `bundle.createUpdaterArtifacts`，workflow 用 `--config` 合并。本地 `npm run build` 不受影响、不需要私钥。
- **顺序**：`latest.json` 随 draft 一起上传，但 `releases/latest/...` 只解析**正式版**——所以构建完必须走第 5 节发布，自动更新才生效；草稿阶段的客户端仍看不到。
- **安装包类型要匹配**：`latest.json` 为每种安装包各生成一个 key（`windows-x86_64-nsis` / `-msi`、`linux-x86_64-appimage` / `-deb` / `-rpm`、`darwin-*-app`），客户端按自己被打包时的类型（二进制里 `__TAURI_BUNDLE_TYPE` 标记）选对应条目——所以用户用哪种安装包装的，就继续用同种安装包更新，别中途换类型。macOS 仍受未签名/Gatekeeper 影响。
- **首次**：v0.3.0 是第一个带 updater 的版本，用户必须手动装一次；从 v0.3.1 起才走应用内更新。
- **轮换密钥**：换 key 等于切断旧客户端（它们公钥对不上），只能手动引导一次；非必要不换。

## 相关文件

- `.github/workflows/release.yml` — 构建矩阵、产物命名、draft 行为、签名 env
- `src-tauri/tauri.conf.json` — 打包版本号（唯一来源）、updater 端点与公钥
- `src-tauri/tauri.updater.conf.json` — CI 专用：生成更新包与 `.sig`
