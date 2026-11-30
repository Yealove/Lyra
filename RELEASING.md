# 发布流程

发布 = 打 `v*` 标签并推送。`.github/workflows/release.yml` 在三平台并行构建安装包，自动创建 **draft** Release 并上传产物；构建全绿后用 `gh` 补 Release Notes 并转正式版。

## 0. 前置

- `gh` 已登录且有 `repo` 权限：`gh auth status`
- 工作区干净、`main` 已推送：`git status --short`、`git log --oneline origin/main..HEAD`
- 发布用的机器只需 Git 与 `gh`，本地不需要能构建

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

`prepare` job 在构建**开始前**建好 draft Release，此时资产仍在上传。**必须等 4 个 job 全绿**，再确认 9 个资产齐全：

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

若 `gh api 'repos/OWNER/REPO/releases?per_page=5'` 看到**两个同 tag 的草稿**（v0.2.0 踩过，资产被劈成 4+5）：4 个 build job 同一秒"找不到就建"的竞态，已由 `prepare` job 消除。补救：从少资产的那个草稿逐个下载缺的文件（`gh api repos/OWNER/REPO/releases/assets/<id> -H "Accept: application/octet-stream" > 文件`），`gh api -X DELETE repos/OWNER/REPO/releases/<id>` 删掉它，再 `gh release upload <tag> <文件>` 传到保留的草稿，最后核对 9 个。

资产名由 workflow 的 `assetNamePattern: 'Lyra_[version]_[arch][_setup][ext]'` 强制 ASCII——`productName` 是中文，GitHub 会剥离非 ASCII 前缀（v0.1.1 / v0.1.4 踩过）。改这个名字前先确认 tauri-action 版本：`@v0` 用 `assetNamePattern`，dev 分支改名成 `releaseAssetNamePattern`。

## 5. 写 Notes 并发布

标题由 workflow 固定为 `好好听歌 vX.Y.Z`，不用改。Notes 三段式（沿用 v0.1.6 起的格式）：`## 更新内容` → `## 下载` → 未签名说明。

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

> 安装包未做代码签名，macOS 首次打开需右键 → 打开，Windows SmartScreen 提示点「仍要运行」。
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

期望 `isDraft=false`、`isPrerelease=false`、`n=9`；`gh release list` 里该版本为 `Latest`。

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

## 相关文件

- `.github/workflows/release.yml` — 构建矩阵、产物命名、draft 行为
- `src-tauri/tauri.conf.json` — 打包版本号（唯一来源）
