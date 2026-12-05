# 接入后的连续生图模式

**2026-11-14 已按用户要求停用，恢复 3D Avatar。** 本文以下保留历史实验记录，不是当前默认启动方式；SD-Turbo 不再自动占用显存，当前使用方法见根目录 README。

本机已启用。Chrome 扩展重新加载并刷新 YouTube 后，在 Display 选 **AI video · experimental**，同意音频处理，点击 **Start AI video**。保留原字幕；**3D rig** 可切回原骨架显示。没有调用付费生图或 Signapse API。

处理链路：完整 WebM 音频段 → CPU Whisper → RoboSTAR → 隔离的无界面浏览器渲染骨架帧 → SD-Turbo / StreamDiffusion / TAESD → WebM → 原有播放队列。没有上传 YouTube 视频文件，也没有截取视频画面作为生图输入。

2026-11-14 已增加字幕优先：开启英文 CC 时直接读取可见字幕、去掉滚动重复词，短暂合并后直接送动作/生图，跳过收音和 Whisper。没有字幕时保留音频路径。字幕是当前画面的文字，不是预先取得的整片时间轴；自动字幕修订、隐藏字幕、YouTube 页面变动及后台标签页节流仍可能影响覆盖。

## 本机实测

2026-11-13，RTX 4050 Laptop 6 GB。合成语音真实转录为 `Today we will learn how plants use sunlight to grow.`，再调用 `/api/framegen`：17 帧、1.42 秒视频、动作及生图 HTTP 链路 7.12 秒。其中动作生成 2.215 秒，生图与编码 2.588 秒；其余包含骨架浏览器启动/渲染和数据传递。CPU 转录另用 0.662 秒，不含录音等待。

第二条 `Please open the book.`：20 帧、1.67 秒视频，HTTP 链路 4.77 秒，动作生成 0.922 秒，生图及编码 1.954 秒。两套模型常驻，GPU 作业互斥；生图提示词编码后释放文本编码器，动作任务结束释放未用显存缓存。Windows 上并行加载曾导致动作 worker 原生退出，现改为先加载动作模型、就绪后再加载生图模型。

11 月 14 日改为复用源骨架浏览器，并用软件 WebGL 避免抢占 CUDA。六次真实文字请求成功，顺序耗时约 5.30、2.42、5.64、10.55、7.78、2.55 秒，详见 `output/framegen-live/latency-report.json`。首条源帧捕获约 1.12 秒，后续短句约 0.16 秒；此前每条都会启动/关闭 Chrome。后来本机选择已有的轻量 headless shell、增加空闲 15 秒释放；切换后仍需以具体实测为准。

一个音频段包含多个句子时，先完成的句子现在立即交付，不再等待该段最后一句。媒体下载失败会明确计为失败，而不是静默计为完成。新增 `output/local-inference.jsonl` 记录失败阶段，动作异常保留 traceback；旧截图的第 3 段失败没有足够旧日志还原，不能声称已找到唯一根因。

实际输出、逐段数据和 Chrome 检查记录在 `output/framegen-live/`。这证明技术链路可运行，不证明手语含义完整或稳定实时。图片可能改变手指、脸和构图；没有 ASL 使用者验证。

## 运行与配置

本机 `.env.motion.local` 保持私有，已配置 `ENABLE_FRAMEGEN=1`、`.venv-frames` Python、Chrome 和已有 Playwright FFmpeg。运行 `npm start`，等待 `/api/health` 的 `transcriptionReady`、`motionReady`、`framegenReady` 都为 `true`。`generationEnabled` 保持 `false`。

本机后续已将源骨架渲染器指向现有 Chromium headless shell，而非观看者的 Chrome。不会为每个短句新开进程；15 秒无请求后释放。Playwright 的默认下载路径与本机已装的浏览器版本不同，因此本机显式配置了已验证的可执行文件，没有再下载浏览器。

- 固定输出 384×384、12 fps；最多输入 400 个 20 fps 动作帧，重采样为最多 240 张骨架图；按实际动作时长播放，不把短输出拉长假装覆盖音频。
- 约 4 秒收音段，文字超出短语限制时继续按序拆分。积压缓冲、暂停保留、跳转丢弃旧会话结果和尾段排空沿用原队列。
- `/api/framegen` 和生成的 `/media/<uuid>.webm` 都需要 app token；扩展后台同源下载为 Blob，保留 WebM 类型以兼容 YouTube CSP。
- 临时视频在 `output/companion/`，本轮最多保留 32 份，较旧视频可能不可再次下载。扩展已下载的 Blob 不受删除影响；重启后旧媒体 URL 失效。
- 错误不会自动切到付费 API 或固定示例。日志在 `output/framegen-worker.log` 和 `output/motion-worker.log`。
- 环境复用原来的 CUDA Torch、在独立 `.venv-frames` 中使用较早的 Diffusers/Transformers，不替换动作模型的 Transformers 版本。模型与源代码版本见 `output/framegen/asset-manifest.json`。
- 本机后台 PID 在 `output/backend.pid`，启动日志在 `output/backend.log` / `backend-error.log`。已有后台占用 4318 时不要另外运行 `npm start`，避免重复加载模型。

## 可复现检查

```powershell
npm test
.\.venv-frames\Scripts\python.exe -m unittest discover -s framegen -p test_worker.py
node --env-file=.env.local framegen/smoke.mjs
node scripts/framegen-browser-check.mjs
```

`smoke.mjs` 实际调用本机两个模型，不调用付费 API。浏览器检查播放这些真实输出，但原视频和扩展传输使用合成测试环境，不可当作真实 YouTube 收音证明。Docker 配置已补充生图环境、Chromium、FFmpeg 及模型挂载路径；云端未构建、未部署。

新增检查：`node scripts/caption-browser-check.mjs` 验证滚动字幕/暂停/跳转/音频回退；`node scripts/caption-extension-check.mjs` 在模拟 YouTube CSP 页面中运行真正的 MV3 扩展、offscreen 队列和本机模型并播放输出。后者不以 Playwright 的 offscreen 网络事件推断无 ASR（该环境不暴露这些请求）；跳过收音/Whisper 由 background/offscreen 的独立测试验证。当前 Node 60 项通过，打包 ZIP 为 18 个运行文件且不含密钥。
