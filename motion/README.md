# 本机模型验证结果

**0.3.2 本地姿态试验：** `.env.motion.local` 当前设为 `MOTION_POSE_PROFILE=experimental-inverse`。该假设将身体旋转取逆、手部按绝对姿态处理并反射右手转轴，不再额外加手部均值；运行时不需要私有参考 NPZ。它只通过了本轮几何与播放检查，源格式及 ASL 含义未验证。改回 `MOTION_POSE_PROFILE=smplx-offsets` 并重启可恢复原对照模式（该模式仍需要私有 NPZ，且有历史后掰问题）。两种模式均不应称为可靠 ASL 翻译。79 项 Node、11 项动作 Python 检查通过。见 [试验结果](../output/local-pose-trial/review.md)。

**0.3.0：** 运行时需要现有私有 `models/smplx/SMPLX_NEUTRAL.npz`（位于 MOTION_MODEL_DIR 的同级 smplx/，或由 MOTION_SMPLX_MODEL 指定）。只读取两个默认手部姿态数组，在轴角空间加一次并标记 handPose=smplx-absolute；原网格不发送到浏览器。旧未校准输出会被新扩展拒绝。79 项 Node、9 项动作端 Python，以及两种完整字幕来源的真实扩展链路检查通过。

源旋转传递检查与模型语义质量分开：两句、1,920 个关节姿态的旋转链对照通过，但 float32 下两个不同句子仍产生相同动作。当前不能当作可靠实时翻译器。最新证据见 [手部与动作源核查](../output/model-quality/hand-fix-review.md)。FP32 对照前需停止常驻模型，避免两份模型同时占用显卡。加载器已改为 16 MiB 分块，保留权重验证并降低整张量临时内存峰值。

以上相同动作结论限于默认预测时长。补充的 bf16 固定 6 秒模式已产生不同动作，但参考还原仍有持续颈后手腕姿态；float32 固定时长因主机内存不足未完成。生产默认未变。

**2026-11-14 SMPL-X 参考：** 已使用电脑现有的中性模型，无新大模型下载。可选的 `requirements-reference.txt` 仅为 CPU 诊断安装小型 `smplx` 代码。执行 `motion/reference_probe.py` 用官方 LBS 和独立 SciPy 旋转链还原保存动作，再执行 `node scripts/hand-reference-check.mjs` 对照实际手模型。参考模型不进入 ZIP 或公开资源。

**2026-11-14 接入核查：** 原下载列表漏掉了随权重发布的 `retrieval/word2code.json`，worker 也没有使用官方默认的词语提示。现已加入 2,206 词的固定版本词典，调用原版关键词提取与提示格式，仍以完整英文句子为主输入。响应附带 `promptMode`、`retrievalUsed` 和 `retrievedKeywords`；它们是调用元数据，不是正确率。

四句、八次真实有／无提示推理及词表编号检查完成，两次 HTTP 输出与独立官方提示版本的动作数组完全一致。详见 [质量核查](../output/model-quality/review.md)。当前手部渲染仍近似，原始 SMPL-X 还原与 ASL 含义未验证；不要把提示变化或数值检查当作语言质量提升的证明。

验证日期：2026-11-13。RTX 4050 Laptop 6 GB，驱动 546.18，Python 3.10.20，PyTorch 2.5.1+cu121，bf16。没有购买服务或调用付费视频生成。

## 已取得的证据

- 官方 RoboSTAR 权重已下载，版本为 `bf0ed2f3bf43b8a1d9def85ca8ab51bef5a10b06`；源码为 `2371ba3e7cdd57242b4a96709a977eabc298e940`，未修改源码。
- `loading.py` 逐张量读取 F32 权重，验证字段、尺寸、缺失项及共享参数一致性，避免 Windows 整文件内存映射的提交内存峰值与访问异常。完整模型加载约 14.26 秒，575 个生成器状态项成功匹配。
- 第一条测试：`Today we learn how plants use sunlight to grow.`，生成 28 帧／1.4 秒动作，生成耗时 1.388 秒。PyTorch 分配显存峰值 2159 MiB，预留显存峰值 3448 MiB；这些不是显卡整体占用或服务器选型保证。
- 四条不同文本已通过真实受鉴权 HTTP 接口取得有限动作：Hello（32 帧，2.396 秒生成）、open the book（32 帧，0.681 秒）、explains the plan（32 帧，0.533 秒）、water cycle 长句（80 帧，1.233 秒）。这轮同时进行了 Avatar 渲染，不能视为隔离负载下的性能基准。
- 合成英文语音 → 实际 CPU Whisper → 实际 RoboSTAR 已跑通：转录 0.493 秒，动作生成 0.645 秒，HTTP 链路共 1.228 秒，不包括录音时间和动作播放。输入是测试语音，不是真实 YouTube 录音。
- 实际模型输出已在 Three.js 骨架中播放至结束，已调整初步显示朝向。骨骼绑定、手形、表情和 ASL 理解度未通过语言使用者验证。

记录保存在 `output/motion/`：`smoke-report.json`、`benchmark.json`、`chain-report.json`、动作 JSON、`asl-smoke.png` 和 `asl-smoke.webm`。输出与模型文件均不进入 Git 或扩展包。

## 本机使用

`.env.motion.local` 已配置模型路径，并强制 `ENABLE_GENERATION=0`。正常执行 `npm start` 或 `Start-Companion.cmd` 会读取它；启动后等待模型就绪，再使用 Chrome 扩展的 Start live ASL。输入优先读取可见英文字幕；无字幕时约每 4 秒收集音频，再完成转录与动作推理。模型未就绪时不能开始，也不会降级为仅转录。

当前源代码在 `tmp/robostar-src`，权重在 `models/robostar`，基础分词器在 `models/mt5`，环境在 `.venv-motion`。2026-11-14 修复了虚拟环境所依赖的基础 Python 丢失问题；基础解释器现保存在项目 `.runtime/python/cpython-3.10.20-windows-x86_64-none`，并验证 CUDA 可用。不要删除该目录；移动这些目录后须同步本机环境配置。

在新 Windows 环境重新准备：

```powershell
uv python install 3.10
uv venv --python 3.10 .venv-motion
uv pip install --python .venv-motion/Scripts/python.exe 'torch==2.5.1' --index-url https://download.pytorch.org/whl/cu121
uv pip install --python .venv-motion/Scripts/python.exe -r motion/requirements.txt
git clone https://github.com/zyjOrz/RoboSTAR.git tmp/robostar-src
git -C tmp/robostar-src checkout 2371ba3e7cdd57242b4a96709a977eabc298e940
.\.venv-motion\Scripts\python.exe motion/download.py --accept-large-download --directory models
node motion/smoke.mjs
```

最后的下载命令会实际下载约 7.3 GB 权重及分词器；运行环境另占空间。先确保网络流量和磁盘空间足够。`smoke.mjs` 会单独加载模型，因此运行前停止已经加载同一模型的后端，避免两份模型同时占用显存。启动命令中的 CUDA 12.1 是本机驱动对应的已测版本，不代表每台云服务器的配置。

模型故障诊断写入 `output/motion/worker.log`；原生进程退出现在会明确报错，不会一直显示 warming up。

## 仍需验证

短句结果证明本机能够运行模型并驱动初步骨架，不能证明 ASL 句意完整或可理解。当前输出为短动作片段，可能存在空档；没有完成字幕般连续、准确的全片翻译验收。精确绑定和面部表情仍需完成；真实 YouTube 长视频、长时间稳定性和云端部署仍未验证。

RoboSTAR 代码许可和权重许可须分别处理；权重页标为 `other`，不因此宣称可商用或可公开提供翻译服务。
