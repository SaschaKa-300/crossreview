import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { browserProject } from './browser-fixture.mjs';

test('trusted HTML can filter, page through local data and navigate in an isolated viewer', { timeout: 60000 }, async t => {
  const { browser, repo, url } = await browserProject(t);
  const write = (name, data) => fs.writeFileSync(path.join(repo, name), data);
  write('Table #1 ü.html', `<!doctype html>
    <link rel="stylesheet" href="style.css">
    <form><input id="query"><button>Filter</button></form>
    <output></output><button id="next">Next</button><a href="detail.htm">Detail</a>
    <script src="https://cdn.example.test/library.js"></script>
    <script type="module" src="table.js"></script>`);
  write('table.js', `
    const rows = await (await fetch('./rows.json')).json();
    let hits = rows, i = 0;
    function draw() { document.querySelector('output').textContent = hits[i]; }
    document.querySelector('form').onsubmit = event => {
      event.preventDefault();
      hits = rows.filter(row => row.includes(document.querySelector('input').value));
      i = 0; draw();
    };
    document.querySelector('#next').onclick = () => { i++; draw(); };
    draw();`);
  write('rows.json', '["apple","pear","peach"]');
  write('style.css', 'output { color: rgb(1, 2, 3) }');
  write('detail.htm', '<p>Detail page</p>');
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // No Internet requests. Stand in for a page that uses a hosted library.
  let onlineRequests = 0;
  await page.route('https://cdn.example.test/library.js', route => {
    onlineRequests++;
    return route.fulfill({ contentType: 'text/javascript', body: 'document.body.dataset.lib = "ready";' });
  });
  await page.addInitScript(repo => {
    if (window === top) localStorage.setItem('aw.repo', repo);
  }, repo);
  await page.goto(url);
  await page.locator('#tree .node').filter({ hasText: 'Table #1' }).click({ modifiers: ['Alt'] });
  const frame = page.frameLocator('#viewer iframe');
  assert.ok(await frame.locator('input').isDisabled());
  await page.getByRole('button', { name: 'Run HTML' }).click();
  await frame.getByText('apple').waitFor();
  assert.equal(await frame.locator('output').evaluate(el => getComputedStyle(el).color), 'rgb(1, 2, 3)');
  await frame.locator('input').fill('pea');
  await frame.locator('input').press('Enter');
  await frame.getByText('pear').waitFor();
  await frame.locator('#next').click();
  await frame.getByText('peach').waitFor();
  await page.locator('#viewer-tools [aria-label="Expand"]').click();
  assert.equal(await frame.locator('output').innerText(), 'peach');
  assert.equal(await frame.locator('body').evaluate(() => {
    try { return top.document.title; } catch (e) { return e.name; }
  }), 'SecurityError');
  // Let Chrome position the cross-origin frame after expansion.
  await frame.locator('body').evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await frame.locator('a').click();
  await frame.getByText('Detail page').waitFor();
  await page.locator('#viewer-tools [aria-label="Reload HTML"]').click();
  await frame.getByText('apple').waitFor();
  assert.equal(onlineRequests, 0);
  const closed = page.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes('/api/html-preview/'));
  await page.locator('#viewer-toggle').click();
  assert.ok((await closed).ok());
  assert.match(await page.locator('#viewer-body textarea').inputValue(), /table\.js/);
  assert.equal(await page.locator('#viewer.expanded').count(), 0);
  await page.getByLabel('Online', { exact: true }).check();
  await page.getByRole('button', { name: 'Run HTML' }).click();
  await frame.locator('body[data-lib="ready"]').waitFor();
  assert.equal(onlineRequests, 1);
  await page.locator('#viewer-tools').getByRole('button', { name: 'Stop' }).click();
  assert.equal(await page.getByLabel('Online', { exact: true }).isChecked(), false);
  assert.deepEqual(errors, []);
});
