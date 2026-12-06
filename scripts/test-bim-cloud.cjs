const assert = require('node:assert/strict');
const { mkdtemp } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

async function main() {
  const [extension, origin, executablePath, videoFile] = process.argv.slice(2);
  const extensionDir = path.resolve(extension);
  const profile = await mkdtemp(path.join(tmpdir(), 'bim-chrome-'));
  const context = await chromium.launchPersistentContext(profile, {
    executablePath,
    headless: true,
    args: ['--disable-extensions-except=' + extensionDir, '--load-extension=' + extensionDir,
      '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    const fixture = 'https://www.youtube.com/watch?v=bimtest0001';
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 15000 });
    const page = context.pages()[0] ?? await context.newPage();
    const requested = new Set();
    const denied = [];
    context.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === origin) requested.add(url.pathname);
      if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) denied.push(request.url());
    });
    await context.route(/https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/, route => route.abort());
    await context.route(fixture, route => route.fulfill({
      contentType: 'text/html',
      body: '<main id="movie_player"><video muted src="/bim-test.webm"></video><button class="ytp-subtitles-button" aria-pressed="true">CC</button><span class="ytp-caption-segment">Above.</span></main>',
    }));
    await context.route('https://www.youtube.com/bim-test.webm', route => route.fulfill({
      path: videoFile, contentType: path.extname(videoFile) === '.mp4' ? 'video/mp4' : 'video/webm',
    }));
    await page.goto(fixture);
    await page.evaluate(() => {
      globalThis.avatarEvents = [];
      addEventListener('message', event => {
        if (event.data?.type === 'companion.avatar') globalThis.avatarEvents.push(event.data);
      });
    });
    await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
      await chrome.tabs.sendMessage(tab.id, { type: 'companion.open' });
    });
    const locator = page.locator('#sign-companion-root');
    const frame = locator.frameLocator('iframe');
    await frame.locator('canvas').waitFor();
    await page.waitForFunction(() => avatarEvents.some(event => event.loaded !== undefined), {}, { timeout: 18000 });
    const snapshot = () => frame.locator('canvas').screenshot({ timeout: 8000 });
    const aboveStart = await snapshot();
    await locator.locator('mark').filter({ hasText: 'Above' }).waitFor();
    await page.waitForFunction(() => avatarEvents.some(event => event.ended !== undefined));
    assert.notDeepEqual(await snapshot(), aboveStart, '3D pose should advance while YouTube stays paused');
    assert.ok(await page.locator('video').evaluate(video => video.paused));

    await page.evaluate(() => {
      const video = document.querySelector('video');
      document.querySelector('.ytp-caption-segment').textContent = 'Below.';
      video.currentTime = 6;
    });
    await locator.locator('mark').filter({ hasText: 'Below' }).waitFor();
    await page.waitForFunction(() => avatarEvents.filter(event => event.ended !== undefined).length === 2);
    await page.evaluate(() => { document.querySelector('.ytp-caption-segment').textContent = 'di bawah'; });
    await locator.locator('mark').filter({ hasText: 'di bawah' }).waitFor();
    await page.waitForFunction(() => avatarEvents.filter(event => event.ended !== undefined).length === 3);
    assert.equal(await locator.locator('#caption').textContent(), 'di bawah');
    assert.equal(await locator.getByRole('button').count(), 1);
    await page.evaluate(() => { document.querySelector('.ytp-subtitles-button').setAttribute('aria-pressed', 'false'); });
    await locator.locator('#caption').filter({ hasText: 'Waiting for YouTube captions.' }).waitFor();
    assert.ok(requested.has('/index.json'));
    assert.equal([...requested].filter(value => value.startsWith('/clips/')).length, 2);
    assert.deepEqual(denied, []);
    assert.deepEqual(await page.evaluate(() => avatarEvents.filter(event => event.error)), []);
    console.log(JSON.stringify({ extensionInstalled: true, captionFixture: true,
      cloudIndexAndClips: [...requested], localhostRequests: denied.length, webglMotion: true, seek: true,
      automaticPlaybackWhilePaused: true, highlightedMalayPhrase: true, captionsOff: true }));
  } finally {
    await context.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
