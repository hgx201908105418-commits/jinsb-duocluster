# DuoCluster（jinsb 插件源）

将 iPhone Duo 的电量、网络与蜂窝信号三合一状态栏圆环移植到直板 iPhone，基于 `jinsb 2.x` 的 JavaScript 脚本源机制，无需 Xcode 或编译 `.dylib`。

## 功能特性

- **三合一状态栏圆环**：基于 436×436 设计空间矢量绘制（`CAShapeLayer` + `UIBezierPath`），包含外圈电量弧、顶部百分比与矢量充电闪电、中心指示区及底部 4 颗蜂窝信号点。
- **中心指示自动切换**：
  - 连接 Wi-Fi 时显示 Wi-Fi 扇形（按信号等级逐弧点亮）。
  - 飞行模式且无 Wi-Fi 时显示飞机剪影，底部 4 个信号点全部置灰。
  - 仅蜂窝网络时在中心显示 `5G` / `5GA` / `5G+` / `LTE` / `4G` 等制式（优先读取系统原状态栏文本，兜底映射 `STStatusBarDataCellularEntry.type`）。
- **双卡兼容**：针对 `STUIStatusBarDualCellularSignalView` 没有 `activeColor` 的情况做了 `respondsToSelector:` 检查与缓存（规避 `jinsb` Issue #65 日志刷屏），并支持在设置中切换主卡优先、副卡优先或取较强信号。
- **亮暗自适应与零卡顿低开销**：仅 Hook 低频事件（`STUIStatusBar._updateWithAggregatedData:` / `_updateStyleAttributes` / `setForegroundColor:`），不 Hook `layoutSubviews` 或 `STUIStatusBarStringView.applyStyleAttributes:`；所有 Hook 回调内不做同步跨进程树遍历，全部通过 `after()` 异步防抖刷新，并内置缓存快速路径与 5 秒轻量兜底轮询，彻底避免拖慢桌面点击和滑动响应。
- **屏幕绝对对称锚点防偏移**：统一按 `UIScreen.mainScreen.bounds.width`（`screenW × 0.838 + offsetX`）换算到当前 `STUIStatusBar` 坐标并设置 `UIViewAutoresizingFlexibleLeftMargin`，在桌面、锁屏、App 白屏与负一屏/App 资源库之间保持像素级一致。
- **安全还原**：为隐藏的原生视图、可选隐藏的锁屏右上角控制中心横条以及自绘容器都注册了 `whenGone()`；关闭插件或退出 `jinsb` 后会自动恢复原生状态栏。

## 兼容要求

- 目标机型：直板 iPhone（`package.json` 已设置 `"only": "bar"`，默认按 iPhone 17 Pro 逻辑宽度 `402×874` / `@3x` 校准）。
- 系统版本：iOS 27.0 – 27.2.1（依赖 `jinsb` 支持的系统范围）。
- `jinsb` 版本：**至少 `1.0.11`，推荐 `2.x`**（A19 Pro 开启 MTE，旧版 `jinsb` 会把 `CGPath` / `CGColor` 指针截断为 JS number 导致 SpringBoard 崩溃）。
- 请勿在 LiveContainer 中运行 `jinsb`，需保留 `arm64e` 直接签名安装。

## 3 步发布到 GitHub Pages 并订阅

1. 新建一个公开 GitHub 仓库（例如 `jinsb-duocluster`），将本目录全部内容推送到 `main` 分支：
   ```bash
   git init -b main
   git add .
   git commit -m "feat: initial DuoCluster jinsb source"
   git remote add origin https://github.com/<你的用户名>/jinsb-duocluster.git
   git push -u origin main
   ```
2. 在仓库页面打开 **Settings → Pages → Build and deployment**，将 **Source** 设为 **GitHub Actions**。`.github/workflows/pages.yml` 会自动运行测试、执行 `tools/make_source.py . -o public` 并部署。
3. 等 Actions 变绿后，打开手机上的 **jinsb → Sources → `+`**，填入：
   ```text
   https://<你的用户名>.github.io/jinsb-duocluster/
   ```
   安装 **DuoCluster**，在 Tweaks 中开启后按需调整设置即可。

## 本地测试与构建

```bash
# 语法检查
node --check tweaks/DuoCluster/tweak.js

# 运行 jinsb Script.m 模拟器测试（无需 npm 依赖）
node --test tests/duocluster.test.mjs

# 重新生成图标（可选）
python3 tools/gen_icon.py

# 构建静态源目录 public/
python3 tools/make_source.py . -o public
```

## 设置项说明

| 设置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| 下拉控制中心 | 展开还原原生 | 可选“展开还原原生”（复用系统控制中心双状态栏原生缩放/交叉淡变过渡，平滑展开完整双卡状态栏并在收起时无缝合并还原）或“保持三合一右对齐”（严格锚定右半区不左移） |
| 显示电量百分比 | 开 | 关闭后显示完整 C 形电量环 |
| 充电时显示闪电 | 开 | 充电时在百分比右侧绘制矢量闪电（同时需开启百分比） |
| 无 Wi-Fi 时显示 5G/LTE | 开 | 仅蜂窝网络且非飞行模式时在中心显示网络制式 |
| 双卡信号源 | 主卡优先 | 可选主卡优先 / 副卡优先 / 取较强信号 |
| 颜色模式 | Duo 风格 | 可选 `Duo 风格`（健康绿色/低电量黄/≤20%红，其余随亮暗自适应）、`Duo 电量变色`（>50%绿、21–50%橙、≤20%红）、`自适应`、`纯白`、`纯黑`、`自定义` |
| 自定义色 | `FFFFFF` | 支持 `RRGGBB` 或 `AARRGGBB`（可带 `#`） |
| 缩放大小 | `100%` | `60%` – `160%`（100% 约 24–26 pt） |
| 水平微调 | `0 pt` | `-30` – `+30`，向右为正 |
| 垂直微调 | `0 pt` | `-20` – `+20`，向上为正 |
| 隐藏锁屏右上角控制中心横条 | 关 | 隐藏 `CSTeachableMomentsContainerView` 内的控制中心引导横条 |

电量环颜色规则：充电中为绿色（`#34C759`），低电量模式为黄色（`#FFCC00`），电量 ≤ 20% 为红色（`#FF3B30`）；`Duo 风格` 下正常电量保持绿色，`Duo 电量变色` 下 21%–50% 为橙色（`#FF9F0A`），`自适应` 下跟随系统亮暗。

## 真机调试（iPhone 17 Pro / iOS 27.0.1）

如果真机升级某个 iOS 27 小版本后发现位置偏了、某类原生图标没隐藏，或锁屏横条类名变化，可用 `jinsb` 的调试入口检查真实视图树。

以启动参数 `inject cmd` 运行 `jinsb`，向 App 的 `Documents/rl_cmd.txt` 写入以下诊断命令，结果会输出到日志：

```text
js views("STUIStatusBar").map(b => ({ fg: String(b.foregroundView()), subs: b.foregroundView().subviews().map(v => [String(v.class()), v.frame(), v.isHidden()]) }))
```

检查双卡信号视图和锁屏横条属性：

```text
js views("STUIStatusBarDualCellularSignalView").map(v => v._shortMethodDescription())
js views("CSTeachableMomentsContainerView").map(v => v._ivarDescription())
```

## 目录结构

```text
jinsb-duocluster/
├── .github/workflows/pages.yml   # 测试、构建并部署 GitHub Pages
├── source.json                   # 源元数据
├── icon.png                      # 源图标（256×256 RGBA）
├── tools/
│   ├── make_source.py            # jinsb 官方兼容打包脚本（含 SHA-256）
│   └── gen_icon.py               # 纯标准库图标生成脚本
├── tweaks/DuoCluster/
│   ├── package.json              # 插件清单与 12 项设置 schema
│   ├── tweak.js                  # 核心脚本实现
│   └── icon.png                  # 插件图标（256×256 RGBA）
├── tests/
│   └── duocluster.test.mjs       # 模拟 Script.m 桥接行为的自动化测试
└── public/                       # make_source.py 构建输出（可直接托管）
```

## 致谢与许可

- 圆环几何坐标、贝塞尔曲线参数与状态栏布局思路参考自 [34306/DuoBar](https://github.com/34306/DuoBar)。
- `tools/make_source.py` 与插件运行规范基于 [34306/jinsb](https://github.com/34306/jinsb)。
- 架构防坑（`try/catch`、`equalObj`、去重日志、安全还原）参考了 `8dcool` 的 `BlurTune`。
