// Run with npm run test:terminal. Uses installed Chrome and the real host PTY.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserProject } from './browser-fixture.mjs';

test('live terminal survives delayed thread switches, reload, scrolling and resizing', { timeout: 90000 }, async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const command = '"' + process.execPath + '" "' + path.join(root, 'test/fixtures/terminal-stream.mjs') + '"';
  const { browser, createThread, repo, url } = await browserProject(t, [{ id: 'stream', name: 'Stream', command }]);
  const first = await createThread('First');
  await createThread('Second');
  const page = await browser.newPage({ viewport: { width: 1320, height: 800 }, deviceScaleFactor: 1.25 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // Delay delivery to the application, keeping the real WebSocket in order.
  await page.addInitScript(({ repo, id }) => {
    localStorage.setItem('aw.repo', repo);
    localStorage.setItem('aw.thread.' + repo, id);
    window.WebSocket = class extends WebSocket {
      set onmessage(handler) {
        super.onmessage = event => {
          if (window.held) window.held.push({ msg: JSON.parse(event.data), deliver: () => handler(event) });
          else handler(event);
        };
      }
    };
  }, { repo, id: first.id });
  await page.goto(url);
  const rows = page.locator('.xterm-rows');
  const visible = text => page.waitForFunction(text =>
    document.querySelector('.xterm-rows')?.textContent.replaceAll('\u00a0', ' ').includes(text), text);
  const select = async title => {
    await page.locator('.ttab').filter({ hasText: title }).click();
    await page.locator('.ttab.on').filter({ hasText: title }).waitFor();
  };
  await visible('Stream ready');
  await select('Second');
  await visible('Stream ready');
  fs.writeFileSync(path.join(repo, 'release'), '');
  await visible('Background marker');
  await page.waitForFunction(async id => {
    const r = await fetch('/api/terminal/output?agent=stream&t=' + id);
    return (await r.json()).data.includes('marker');
  }, first.id);
  await page.evaluate(() => { window.held = []; });
  for (const title of ['First', 'Second', 'First']) await select(title);
  await page.waitForFunction(id => window.held.filter(({ msg }) =>
    msg.type === 'replay' && msg.id === id && msg.continued && msg.data.includes('marker')).length >= 2, first.id + '|stream');
  await page.evaluate(() => {
    for (const { deliver } of window.held) deliver();
    window.held = null;
  });
  await visible('Background marker');
  fs.writeFileSync(path.join(repo, 'scroll'), '');
  await visible('Sample 3');
  assert.equal((await rows.textContent()).split('marker').length - 1, 1);
  await visible('Sample 90');
  await page.reload();
  await visible('Sample 90');
  await page.locator('.xterm-screen').hover();
  await page.mouse.wheel(0, -180);
  await page.locator('.jump-latest').waitFor();
  const top = () => rows.locator(':scope > div').first().textContent();
  const anchor = await top();
  await page.setViewportSize({ width: 1050, height: 720 });
  await page.waitForFunction(() => {
    const pane = document.querySelector('.pane-body'), screen = pane.querySelector('.xterm-screen');
    return screen.clientWidth <= pane.clientWidth && screen.clientHeight <= pane.clientHeight;
  });
  assert.equal(await top(), anchor);
  await page.locator('.jump-latest').click();
  await visible('Sample 90');
  // Keep the grid live while the renderer is offscreen, as when a
  // cached pane rejoins a thread before its intersection callback.
  const terminal = page.locator('.pane-body .xterm');
  const height = await page.locator('.xterm-screen').evaluate(el => el.clientHeight);
  await terminal.evaluate(el => new Promise(resolve => {
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(el);
    el.style.transform = 'translateY(200vh)';
  }));
  await page.setViewportSize({ width: 980, height: 565 });
  await page.waitForFunction(old => document.querySelector('.xterm-screen').clientHeight < old, height);
  await terminal.evaluate(el => el.style.removeProperty('transform'));
  await visible('Sample 90');
  assert.ok(await page.locator('.jump-latest').isHidden());
  // Hold all messages before the parser. The PTY should finish without
  // waiting for this browser, and delivery should be bounded per pane.
  await page.evaluate(() => { window.held = []; });
  fs.writeFileSync(path.join(repo, 'burst'), '');
  await page.waitForFunction(async id => {
    const r = await fetch('/api/terminal/output?agent=stream&t=' + id);
    return (await r.json()).data.includes('Burst complete');
  }, first.id, { polling: 250 });
  const queued = await page.evaluate(() => {
    let length = 0;
    for (const { msg, deliver } of window.held) {
      if (msg.type === 'output') length += msg.data.length;
      deliver();
    }
    window.held = null;
    return length;
  });
  assert.ok(queued < 768 * 1024, 'too much unparsed output: ' + queued);
  await visible('Burst complete');
  await visible('Output 13999');
  assert.equal((await rows.textContent()).split('Burst').length - 1, 1);
  assert.deepEqual(errors, []);
});
