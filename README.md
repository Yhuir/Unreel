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

## 口播字幕

默认开启。命令行支持 `--captions`、`--no-captions` 和 `--model-dir DIR`。无音轨、稳定环境声或未检测到人声能量时不启动转写。单条素材超过 7 分钟时跳过转写。转写失败不阻止成片，命令行结果的 `captionWarning` 或放映页会说明原因。

本地导演和云端账号模式在本机转写。按 `UNREEL_WHISPER_BIN`、模型目录下的 `bin/whisper-cli`、系统 PATH 的顺序查找 whisper.cpp 的命令行程序。首次需要转写且已安装程序时，自动下载并校验约 148 MB 的多语种 `ggml-base.bin`。桌面版保存在用户数据目录下的 `models`，命令行默认为 `~/.unreel/models`。完全离线使用前可预先放入同一模型，安装包不包含模型。

直接选用 Antigravity、Gemini 或 OpenAI 时，开启字幕会将符合条件素材的单声道 16 kHz 音频发送到所选 API。转写结果保存在项目的 `unreel.json` 中。导演只接收句界秒数，不接收转写正文。剪辑变更后，字幕会随主镜头重新对齐并烧录到导出影片。
