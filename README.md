# Sign Language Everywhere

A reader can know a sign in Bahasa Isyarat Malaysia (BIM) and still be unfamiliar with the written word. This project keeps the original Malay or English sentence visible while a 3D avatar plays a term or previews a sequence for a supported sentence.

**Start here:** [Watch the short caption demo](docs/demo/bim-cloud-demo.mp4) · [Read the English pitch](docs/BIM-Pitch-Outline-EN.md) · [See the implementation plan](docs/BIM-PRODUCT-HANDOFF.md).

![Avatar in the YouTube caption prototype](docs/demo/verified-frame.png)

## What teammates can try

| Entry point | How to try it | Current scope |
| --- | --- | --- |
| Text lookup | Run `npm run start:bim` from the repo root and open <http://127.0.0.1:4328/bim-lookup.html>. | Choose **Sign sentence** for a sentence or **Look up sign** for a single term. |
| Web selection | Load the BIM extension, select text on a webpage, then choose **Look up a BIM sign** from Chrome's context menu. | Choose **Sign sentence** in the overlay when a sentence is selected. |
| YouTube captions | Refresh the video, turn on captions and choose **Open YouTube BIM signing** from the extension. | Supported captions play automatically and turn green while the avatar signs. The sentence demo uses the local BIM model. |
| Meeting or classroom captions | In Meet, turn on captions and choose **Open BIM signing** once. For classroom, open <http://127.0.0.1:4328/classroom.html> and choose **Try a sample caption**. | Meet plays supported captions automatically. In classroom choose **Sign caption**. The classroom sample works without a microphone or key. Live classroom speech needs a region, key and microphone permission for Azure Speech F0. |

Build the BIM extension with Python 3:

~~~sh
python scripts/package-extension.py --bim-origin https://bim-motion-library.tanjunyong9960.workers.dev
~~~

The [BIM Chrome extension](http://127.0.0.1:4328/downloads/bim-sign-lookup.zip) is written to `output/youtube-bim-cloud-extension.zip`. Extract it and select the directory containing `manifest.json` via **Load unpacked** in Chrome's Extensions page. One installation covers web selection, YouTube and Meet. The [cloud index](https://bim-motion-library.tanjunyong9960.workers.dev/index.json) serves demo motion assets.

## Local sentence preview

Run `npm run start:bim-model` in a second terminal to start the local sentence model. The launcher uses a Windows llama.cpp executable and Qwen2.5-1.5B-Instruct GGUF under `output/bim-local-ai`. Set `BIM_LLAMA_SERVER` and `BIM_MODEL_FILE` to use other local paths. The model and server must be running for sentence preview in the page or demo extension.

Try “The book is above the table.” or “Pen itu di bawah buku.” The experimental preview supports affirmative above/below statements using book, pen, table and chair. The local model identifies the located object, reference object and spatial relationship. The player uses the proposed reference-object-first order and joins the animations. BIM user review is pending for this sequence method. A sentence outside this scope or with a missing motion produces a status message.

You can also select **above** or **di bawah** in the original sentence to play its isolated sign. Try **shelf** for an unlisted term. A failed download offers **Try again**. Switching terms cancels previous playback. A confirmed sign requires a BIM review record for its meaning and motion version.

## BIM library review

The [internal review page](http://127.0.0.1:4328/bim-review.html) is available on the local server.

After confirming that a reviewer uses BIM, a maintainer can create a reviewer access code locally. The reviewer uses that code to save their own decisions.

~~~sh
npm run start:bim -- enroll-reviewer "Reviewer name" "Verification reference"
~~~

Each approval applies to a language, sense definition and motion SHA-256. If a replacement motion is returned, the local release uses the previous approved motion for the same sense when one exists. The [local release index](http://127.0.0.1:4328/api/bim/published) lists approved motions. The lookup page sends a term, language and reason only when the reader chooses **Flag for review**.

## Approved pilot build

`npm run stage:bim-pilot` writes a self-contained website to `output/bim-reviewed-pilot-*` after checking the local approval records and motion hashes. It requires at least one approved motion. The staged site serves the approved clips and includes their source credits and licences. The staged website performs text lookup only, with no Azure Speech configuration.

Once that directory is served from the approved HTTPS pilot origin, build its browser extension with `python scripts/package-extension.py --reviewed-pilot-origin https://your-pilot-host`. The approved extension reads the release from that origin. The demo extension and approved pilot extension have separate ZIP names.

## Context research

Run `node scripts/evaluate-bim-context.mjs` to compare explicit rules and a small trained ranker on the two English *right* senses. The evaluation uses synthetic cases with separate training, threshold-selection and holdout sets. Both methods can abstain. The [sentence study guide](docs/BIM-SENTENCE-STUDY.md) explains how to prepare a blinded trial from fluent BIM source signing and assess an independent retelling.

## Repository map

| Folder | Contents |
| --- | --- |
| [docs](docs) | Current pitch, product handoff and motion review guide. The current demo recording and its test report are in [docs/demo](docs/demo). |
| [assets/bim](assets/bim) | Above, Below and One, distributed under CC BY-NC-SA 4.0. The index credits the MySign creators, lists source files and explains the conversion. The demo entries still need BIM user review. |
| [public](public), [server](server) | Classroom page, local server and historical demo routes. |
| [extension](extension), [pilots/meet](pilots/meet) | YouTube companion, shared Three.js avatar and standalone Meet experiment. |
| [scripts](scripts), [tests](tests) | Conversion, motion checks, joining, packaging and tests. Running research batches requires separately obtained recordings and model dependencies. |
| [deploy/bim-motion](deploy/bim-motion) | Configuration for the cloud motion library. |
| [submission](submission) | Earlier YouTube Sign Companion submission and demo. These files describe that milestone. |

Run the JavaScript tests from the repo root with `npm ci` followed by `npm test`. The classroom launcher and BIM extension build do not require downloading the research models. Research recordings, backup inventories and credentials stay in the local research workspace.
### Full local BIM demo

On the demo computer, run `npm run start:bim-full` and open [BIM sign lookup](http://127.0.0.1:4340/). This builds the local library from the admitted clips in the adjacent research workspace. The embedded Qwen setup and cached speech models provide local sentence ordering and classroom transcription.

Use **Browse the local library** to find English or Malay terms, or **Classroom captions** to test the microphone. **Get Chrome extension** downloads the local demo build for webpage selections, YouTube captions and Google Meet captions. Extract it and use **Load unpacked** in Chrome. Keep the demo server running while you use these flows.
