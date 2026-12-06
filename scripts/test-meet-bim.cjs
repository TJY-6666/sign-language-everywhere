const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

async function main() {
  const [extension, executablePath] = process.argv.slice(2);
  const extensionDir = path.resolve(extension);
  const profile = await mkdtemp(path.join(tmpdir(), 'meet-bim-'));
  const context = await chromium.launchPersistentContext(profile, {
    executablePath, headless: true,
    args: ['--disable-extensions-except=' + extensionDir, '--load-extension=' + extensionDir, '--enable-unsafe-swiftshader'],
  });
  try {
    const fixture = 'https://meet.google.com/abc-defg-hij';
    const page = context.pages()[0] ?? await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await context.addInitScript(() => {
      if (self === top) return;
      window.motionCommands = [];
      addEventListener('message', ({ data }) => {
        if (data?.target === 'companion.avatar') window.motionCommands.push({ action: data.action, frames: data.clip?.frames.length });
      });
    });
    await context.route(fixture, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><main>
      <button id="cc" aria-label="Captions" aria-pressed="false">CC</button>
      <div id="captions" role="region" aria-label="Captions" hidden>
        <div><div><span>Earlier speaker</span></div><div>Earlier caption.</div></div>
        <div><div><span>You</span></div><div id="native" class="ygicle">Pen itu di atas buku.</div></div>
      </div>
      <script>cc.onclick = () => { const on = cc.getAttribute('aria-pressed') === 'false'; cc.setAttribute('aria-pressed', String(on)); document.getElementById('captions').hidden = !on; };</script>
    </main></html>` }));
    await page.goto(fixture);
    const overlay = page.locator('#meet-bim-lookup');
    await overlay.getByRole('button', { name: 'Open BIM lookup' }).click();
    await overlay.getByRole('status').getByText('Waiting for Meet captions.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Captions', exact: true }).click();
    await overlay.getByRole('button', { name: 'di atas', exact: true }).click();
    const frame = overlay.frameLocator('iframe');
    await overlay.getByRole('status').getByText('Demo sign · Pending BIM user review', { exact: true }).waitFor();
    assert.equal(await overlay.locator('#caption').textContent(), 'Pen itu di atas buku.');
    await page.locator('#native').evaluate(node => { node.className = ''; node.textContent = 'Pen itu di bawah buku.'; });
    await overlay.getByRole('button', { name: 'di bawah', exact: true }).click();
    await overlay.getByRole('status').getByText('Demo sign · Pending BIM user review', { exact: true }).waitFor();
    assert.equal(await overlay.locator('#caption').textContent(), 'Pen itu di bawah buku.');
    const commands = await frame.locator('body').evaluate(() => window.motionCommands);
    const above = commands.findIndex(command => command.frames === 37);
    const below = commands.findIndex(command => command.frames === 45);
    assert.ok(above >= 0 && below > above && commands.slice(above + 1, below).some(command => command.action === 'reset'));
    await page.getByRole('button', { name: 'Captions', exact: true }).click();
    await overlay.getByRole('status').getByText('Waiting for Meet captions.', { exact: true }).waitFor();
    assert.equal(await frame.locator('body').evaluate(() => window.motionCommands.at(-1).action), 'reset');
    assert.equal(await overlay.getByRole('button', { name: 'Replay' }).isVisible(), false);
    await page.getByRole('button', { name: 'Captions', exact: true }).click();
    await overlay.getByRole('button', { name: 'di bawah', exact: true }).click();
    await overlay.getByRole('status').getByText('Demo sign · Pending BIM user review', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ extensionInstalled: true, meetFixture: true, selectedAboveAndBelow: true, preservesCaption: true,
      cancelsOnRevision: true, captionsOffResetsAvatar: true, captionsOnRestoresLookup: true }));
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
