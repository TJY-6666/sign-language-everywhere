# Sign Language Everywhere

A reader can know a sign in Bahasa Isyarat Malaysia (BIM) and still be unfamiliar with the written word. This project keeps the original Malay or English sentence visible while a 3D avatar plays a sign for a supported expression.

**Start here:** [Watch the short caption demo](docs/demo/bim-cloud-demo.mp4) · [Read the English pitch](docs/BIM-Pitch-Outline-EN.md) · [See the implementation plan](docs/BIM-PRODUCT-HANDOFF.md).

![Avatar in the YouTube caption prototype](docs/demo/verified-frame.png)

## What teammates can try

| Entry point | How to try it | Current scope |
| --- | --- | --- |
| Classroom | On Windows with Node.js 22 or newer, double-click **Start-Classroom.cmd**. If port 4327 is already used by another copy, close that server first. The page opens at <http://127.0.0.1:4327/classroom.html>. | The three sample motions are bundled. Live Malay or English speech requires microphone permission and your own Azure Speech F0 region and key. Enter them in the local page. Try “Pen itu di bawah buku.” |
| YouTube | From the repo root run the Python command below, extract the ZIP, and choose **Load unpacked** in Chrome's extensions developer mode. Refresh a YouTube video with English CC and open the companion. | The pilot matches supported full captions and fetches motions from the cloud. The recorded demo uses controlled captions. “Above.” is a test case. |
| Google Meet pilot | Load [pilots/meet](pilots/meet) as an unpacked Chrome extension. Enter a meeting and turn on captions. | Experiments with the visible caption phrases *di atas* and *di bawah*. Live meeting behaviour still needs testing. |
| Text lookup | First development milestone (M1). See the example below. | Planned. |

Build the BIM extension with Python 3:

~~~sh
python scripts/package-extension.py --bim-origin https://bim-motion-library.tanjunyong9960.workers.dev
~~~

The ZIP is written to `output/youtube-bim-cloud-extension.zip`. The [cloud index](https://bim-motion-library.tanjunyong9960.workers.dev/index.json) serves motion assets. The classroom page runs on the computer that opens it.

## First development milestone

All new product UI uses **English**. Users can enter Malay or English. The older classroom, Meet and extension pilots contain Chinese UI strings.

Paste “The book is above the table.”, select **above**, see the matching sign beside the sentence, and replay it. Selecting **book** keeps the sentence visible and shows “No BIM sign available for this term yet.” For Malay, selecting **di bawah** treats the two words as one expression. A failed download offers **Try again**. Switching terms immediately cancels the previous selection's playback. Document a sign as confirmed only when its meaning and motion have a BIM review record.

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
