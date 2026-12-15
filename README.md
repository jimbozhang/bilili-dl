# bilili-dl

以会员身份下载 B 站视频。手机扫码登录 → 选择画质 → yt-dlp 下载。

近期版本的 Microsoft Edge 和 Chrome 的 cookies 被加密，身份验证困难，因此制作此工具。

## 环境要求

| 依赖 | 用途 | 要求 |
| --- | --- | --- |
| bash | 运行入口脚本 | Windows 下可用 Git Bash |
| Node.js（含 npm） | 扫码登录、格式探测、菜单交互 | 18 及以上 |
| yt-dlp | 下载视频 | 近期版本（支持 B 站 4K） |
| ffmpeg / ffprobe | 合并音视频、探测文件 | 近期版本 |
| npm 包 `qrcode` | 生成登录二维码 | 由工具自动安装 |

## 安装依赖

### Windows（Git Bash）

1. 安装 Git for Windows（自带 Git Bash）：<https://git-scm.com/download/win>
2. 安装 Node.js LTS，任选其一：
   - 官网安装包：<https://nodejs.org/>
   - 命令行：`winget install OpenJS.NodeJS.LTS`
3. 安装 yt-dlp 和 ffmpeg，任选其一：
   - winget：
     ```powershell
     winget install yt-dlp.yt-dlp
     winget install Gyan.FFmpeg
     ```
   - 手动下载：yt-dlp.exe 来自 <https://github.com/yt-dlp/yt-dlp/releases>，ffmpeg essentials 来自 <https://www.gyan.dev/ffmpeg/builds/>。把 `yt-dlp.exe`、`ffmpeg.exe`、`ffprobe.exe` 放到 `~/bin`（即 `C:\Users\<用户名>\bin`）即可，不必改 PATH。
4. 打开 Git Bash 验证：
   ```bash
   node -v          # v18 及以上
   yt-dlp --version
   ffmpeg -version
   ```
   如果 yt-dlp / ffmpeg 放在 `~/bin` 但不在 PATH 中，跳过对应的验证命令即可，入口脚本会自动查找。

### Linux

以 Debian / Ubuntu 为例：

```bash
sudo apt update
sudo apt install -y nodejs npm ffmpeg
```

- 如果发行版自带的 Node.js 低于 18，改用 [nvm](https://github.com/nvm-sh/nvm) 或 [NodeSource](https://github.com/nodesource/distributions) 安装 LTS 版本。
- yt-dlp 任选一种方式安装：
  ```bash
  sudo apt install -y yt-dlp        # 发行版软件源（版本可能偏旧）
  # 或
  pipx install yt-dlp               # 需要 python3 + pipx
  # 或独立可执行文件（不需要 Python）
  sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp
  sudo chmod +x /usr/local/bin/yt-dlp
  ```
- 其他发行版：
  - Fedora：`sudo dnf install nodejs npm ffmpeg`（ffmpeg 可能需要先启用 RPM Fusion）
  - Arch：`sudo pacman -S nodejs npm ffmpeg yt-dlp`

验证：

```bash
node -v && yt-dlp --version && ffmpeg -version | head -1
```

### 依赖查找顺序

入口脚本 `bili-dl` 会自动寻找 yt-dlp 和 ffmpeg，按以下顺序：

- yt-dlp：环境变量 `BILI_DL_YTDLP` → `~/bin/yt-dlp.exe`、`~/bin/yt-dlp` → 项目目录下的 yt-dlp → PATH
- ffmpeg：环境变量 `BILI_DL_FFMPEG_DIR` → `~/bin` → PATH 中 ffmpeg 所在目录

也可以手动指定：

```bash
BILI_DL_YTDLP=/path/to/yt-dlp BILI_DL_FFMPEG_DIR=/path/to/ffmpeg-dir ./bili-dl ...
```

## 安装本工具

```bash
cd bilili-dl
chmod +x bili-dl
npm install        # 安装 qrcode；不执行也可以，首次运行入口脚本时会自动安装
```

把入口加入 PATH（可选，之后任意目录都能直接运行 `bili-dl`）：

- Linux：
  ```bash
  ln -s "$(pwd)/bili-dl" ~/.local/bin/bili-dl
  ```
- Windows Git Bash（Git Bash 下 `ln -s` 默认不是真正的符号链接，建议用启动脚本）：
  ```bash
  mkdir -p ~/bin
  printf '#!/usr/bin/env bash\nexec "%s/bili-dl" "$@"\n' "$(pwd)" > ~/bin/bili-dl
  chmod +x ~/bin/bili-dl
  ```
  并确认 `~/bin` 在 PATH 中。

验证：

```bash
bili-dl --help
```

## 用法

```bash
./bili-dl <B站视频地址或BV号> [-o 输出目录]

./bili-dl https://www.bilibili.com/video/BV1NDsS6UE8D
./bili-dl BV1NDsS6UE8D
./bili-dl "https://www.bilibili.com/video/BV1NDsS6UE8D?p=3"   # 只下载第 3 P
./bili-dl BV1NDsS6UE8D -o D:/videos                           # 指定输出目录
```

## 流程

1. 登录：当前目录存在有效登录状态时直接复用；否则在终端显示登录二维码（同时保存 PNG 到当前目录下的临时目录并给出路径），用手机哔哩哔哩 App 扫码并确认；二维码过期或超时会自动重新生成。
2. 显示登录账号及大会员状态（非大会员时 4K / 1080P 60帧 档位不可用）。
3. 探测可用格式：3 集以内全部探测，多集视频均匀抽样 3 集，按各档位单集码率 × 总时长估算总体积。
4. 显示格式菜单：画质档位、编码（HEVC / AV1 / AVC）、分辨率、帧率、预估占用；超过磁盘剩余空间的选项不可选。
5. 输入编号后调用 yt-dlp 下载到 `<输出目录>/<视频标题>/`，多 P 视频命名为 `001 - 分P标题.mp4`。

## 特性

- 登录凭证、二维码图片等临时文件放在当前目录下的 `.bili-dl-tmp-*` 临时目录中（凭证权限 600），程序退出时（含 Ctrl+C）自动删除
- 登录状态会暂存到当前目录的 `.bili-dl-cookies.json`（权限 600），再次运行时若 cookie 仍然有效会直接复用、跳过扫码；下载完成后自动删除
- 支持 `?p=N` 只下载指定分 P
- 输出目录内 `.download-archive.txt` 记录已完成集数；`.bili-dl-state.json` 记录所选格式与任务信息，中断后在同一目录重新运行同一命令会跳过抽样和菜单直接续传，下载完成后自动删除
- 终端需要 UTF-8 和 ANSI 颜色支持（推荐 Windows Terminal / Git Bash、现代 Linux 终端）

## 文件

- `bili-dl`：bash 入口（定位依赖后调用 `main.js`）
- `main.js`：核心逻辑（扫码登录、格式探测、菜单、调用 yt-dlp）
- `package.json`：npm 依赖（qrcode）
