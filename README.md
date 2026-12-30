# Unreel

## 本地制作

安装 Node.js 22、pnpm、FFmpeg 和 FFprobe 后，在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm fetch-assets
pnpm --filter @unreel/core install:browser
pnpm build
pnpm unreel render ./videos --director local --out ./travel.mp4
```

首次构建会从[创作者的 CC0 录音档案](packages/core/assets/cinematic-memories/MUSIC_LICENSES.md)下载专辑或单曲。脚本核对原始文件和归档内音轨的 SHA-256，再将选曲转成 AAC。后续构建复用本地缓存，`pnpm fetch-assets --verify` 可离线校验。桌面安装包包含这些录音。

默认按色调推荐配乐。命令行可加 `--music <曲目 ID>` 或 `--music-file <本地文件>`。桌面端在「风格」页选择「导入本地音乐」。支持 5 秒至 30 分钟的 MP3、WAV 和 M4A。项目仅保存本地引用和分析结果，导出前请保留原文件。使用云端导演时，导入配乐只发送标识、估算速度、时长和乐段。
