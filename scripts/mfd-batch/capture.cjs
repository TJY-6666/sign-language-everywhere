const { chromium } = require(process.cwd() + '/node_modules/playwright');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const fps = 20;
const target = path.resolve(__dirname, '../..');
const lockPath = path.join(target, 'sample-lock.json');
const iframeSelector = 'iframe[src*="youtube.com/embed/"]';

async function readMetadata(browser, row) {
  const page = await browser.newPage();
  try {
    const url = row.url;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    const selector = row.youtube_id
      ? 'iframe[src*="youtube.com/embed/' + row.youtube_id + '"]' : iframeSelector;
    const iframe = page.locator(selector).first();
    await iframe.waitFor({ timeout: 14000 });
    const source = await iframe.getAttribute('src');
    const youtube_id = source?.match(/\/embed\/([\w-]{11})/)?.[1];
    if (!youtube_id) throw Error('Missing embedded YouTube ID');
    const video = page.frameLocator(selector).first().locator('video');
    await video.waitFor({ state: 'attached', timeout: 14000 });
    const metadata = await video.evaluate(async element => {
      element.muted = true;
      if (element.readyState < 2) {
        await new Promise((resolve, reject) => {
          const settle = error => {
            clearTimeout(timeout);
            element.removeEventListener('loadeddata', ready);
            element.removeEventListener('error', failed);
            if (error) reject(error);
            else resolve();
          };
          const ready = () => settle();
          const failed = () => settle(Error('Video failed to load: ' +
            (element.error?.message || element.error?.code || 'unknown media error')));
          const timeout = setTimeout(() => settle(Error('Video data timed out at readyState ' +
            element.readyState + ', networkState ' + element.networkState)), 18000);
          element.addEventListener('loadeddata', ready);
          element.addEventListener('error', failed);
          if (element.error) failed();
          else element.play().catch(error => {
            if (error.name !== 'AbortError') settle(error);
          });
        });
      }
      element.pause();
      return { duration: element.duration, width: element.videoWidth, height: element.videoHeight };
    }, undefined, { timeout: 22000 });
    const count = Math.ceil(metadata.duration * fps);
    if (!Number.isFinite(metadata.duration) || count < 2 || count > 301 || !metadata.width || !metadata.height) {
      throw Error('Unexpected source metadata ' + JSON.stringify(metadata));
    }
    const time_window_seconds = { start: 0, end_exclusive: metadata.duration, last_frame: (count - 1) / fps };
    return { page, video, sample: { ...row, url, source, youtube_id, fps, ...metadata, count, time_window_seconds } };
  } catch (err) {
    await page.close();
    throw err;
  }
}

async function capture({ page, video, sample }, dir = path.join(__dirname, sample.id), log = true) {
  fs.mkdirSync(dir, { recursive: true });
  try {
    const hash = createHash('sha256');
    for (let i = 0; i < sample.count; i += 1) {
      const jpeg = await video.evaluate(async (element, timestamp) => {
        if (Math.abs(element.currentTime - timestamp) > 0.0005) {
          await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(Error('Seek timed out at ' + timestamp)), 10000);
            element.addEventListener('seeked', () => {
              clearTimeout(timeout);
              resolve();
            }, { once: true });
            element.currentTime = timestamp;
          });
        }
        const canvas = document.createElement('canvas');
        canvas.width = element.videoWidth;
        canvas.height = element.videoHeight;
        canvas.getContext('2d').drawImage(element, 0, 0);
        return canvas.toDataURL('image/jpeg', 0.95).split(',')[1];
      }, i / fps);
      const frame = Buffer.from(jpeg, 'base64');
      hash.update(frame);
      fs.writeFileSync(path.join(dir, 'frame' + String(i).padStart(3, '0') + '.jpg'), frame);
    }
    const { rank, ...metadata } = sample;
    fs.writeFileSync(path.join(dir, 'source.json'), JSON.stringify({ name: sample.id, ...metadata, frame_sequence_sha256: hash.digest('hex') }, null, 2) + '\n');
    if (log) console.log('SOURCE READY', sample.id, sample.count, sample.youtube_id, sample.url);
  } finally {
    await page.close();
  }
}

async function worker(browser) {
  const input = readline.createInterface({ input: process.stdin });
  for await (const line of input) {
    let row;
    try {
      const data = JSON.parse(line);
      row = data.row;
      if (!/^mfd-[0-9]+$/.test(row.id) || !/^[\w-]{11}$/.test(row.youtube_id)) {
        throw Error('Invalid catalog identity');
      }
      let item, failure;
      const malayInitial = row.malay?.[0]?.toLowerCase();
      const malayRoute = malayInitial && 'https://bimsignbank.org/alphabets/' +
        encodeURIComponent(malayInitial) + '/' + encodeURIComponent(row.english || row.malay);
      for (const url of new Set([row.url, row.alternate_url, malayRoute].filter(Boolean))) {
        try {
          item = await readMetadata(browser, { ...row, url });
          break;
        } catch (error) {
          failure = error;
        }
      }
      if (!item) throw failure ?? Error('No usable official page');
      await capture(item, data.directory, false);
      console.log(JSON.stringify({ id: row.id, ready: true }));
    } catch (error) {
      console.log(JSON.stringify({ id: row?.id, ready: false, error: error.message.slice(0, 700) }));
    }
  }
}

async function main(){
 const browser=await chromium.launch({channel:'msedge',args:['--autoplay-policy=no-user-gesture-required']});
 try {
 if (process.argv.includes('--worker')) {
  await worker(browser);
  return;
 }
 const rows=JSON.parse(fs.readFileSync(path.join(target,'selection.json'),'utf8'));
 const items=await Promise.all(rows.map(r=>readMetadata(browser,r)));
 for(const [i,item] of items.entries())if(item.sample.youtube_id!==rows[i].youtube_id)throw Error('Source ID changed');
 fs.writeFileSync(lockPath,JSON.stringify({selected_without_viewing:items.map(it=>it.sample)},null,2));
 await Promise.all(items.map(capture));
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})

