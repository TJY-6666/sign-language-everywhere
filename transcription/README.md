# Local CPU speech recognition

English speech is transcribed by `faster-whisper` / `tiny.en` on the machine running the backend. No paid speech API is required. If the backend later runs on Vultr, captured audio is sent there. Audio is decoded in memory and not stored by this module.

Windows setup from the project root:

```powershell
python -m venv .venv-asr
.\.venv-asr\Scripts\python.exe -m pip install -r transcription\requirements.txt
```

Linux:

```sh
python3 -m venv .venv-asr
.venv-asr/bin/python -m pip install -r transcription/requirements.txt
```

`createTranscriber()` automatically finds this venv. Set `ASR_PYTHON` if Python is elsewhere, and optional `ASR_MODEL` to select another faster-whisper model or a local model directory. The first start downloads the model to `output/asr-cache`; `ready` remains false until it finishes. Network access is required on that first run. The default is English-only `tiny.en`, CPU `int8`, at most four CPU threads. Startup and recognition times depend on the host.

Bridge API:

```js
import { createTranscriber } from './transcription/bridge.mjs';
const asr = createTranscriber();
// Wait until asr.ready; asr.error describes unavailable/warming states.
const { text, seconds } = await asr.transcribe(completeWebmBuffer, 'audio/webm;codecs=opus');
asr.close();
```

Send **complete independent recordings**, 6–10 seconds recommended, 30 seconds maximum, at most 5 MiB. `MediaRecorder.start(timeslice)` produces later chunks that may lack a WebM header: stop/recreate recordings or join all chunks from the same recording before submission. Only one recognition request is processed at a time. `seconds` measures inference time after decoding; it excludes recording duration and model startup. Empty text means no speech was detected; do not send it to the sign-generation API.

The model can mishear speech, particularly names, noise or clipped sentences. This verifies technical transcription, not sign-language correctness. Transcription results should be visible to the user. Cloud providers' billing and signing generation remain separate.

Validation tests (no download/model needed):

```powershell
python -m unittest discover -s transcription -p test_worker.py
node --test transcription/bridge.test.mjs
```

Primary source: [faster-whisper official repository](https://github.com/SYSTRAN/faster-whisper). It documents CPU int8 inference and PyAV decoding without a separate system FFmpeg installation. Package license is MIT; model provenance follows OpenAI Whisper via SYSTRAN's CTranslate2 conversion.

## Actual local check

Dependencies and `tiny.en` have been installed in this project's isolated venv and cache. `sample.wav` is synthetic English generated with the installed Windows System.Speech voice, saying: “Today we will learn how plants use sunlight to grow.” `sample.webm` is the same recording encoded as Opus/WebM using PyAV. They contain no user's speech or captured media.

```powershell
node transcription/smoke.mjs
node transcription/smoke.mjs transcription/sample.webm
```

Both decoded and returned the expected sentence. Measured inference after decoding was 0.386 seconds for WAV and 0.260 seconds for WebM on this machine. This excludes recording time, model loading, network, and sign generation; it is not an end-to-end latency claim. The smoke script closes its worker when done. CPU performance and recognition accuracy on real YouTube audio remain to be measured.
