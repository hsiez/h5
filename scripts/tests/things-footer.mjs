import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.env.THINGS_TEST_URL || 'http://localhost:3130';
const browser = await chromium.launch({ channel: 'chrome' });
try {
  for (const width of [1440, 390]) {
    const mobile = width === 390;
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: mobile });
    const footer = page.locator('footer:has(picture)');
    const belt = footer.locator('a[href="/things/belt"]');
    const requests = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/things/') && !path.startsWith('/things/footer-')) requests.push(path);
    });
    await page.goto(base + '/things');
    const before = await footer.boundingBox();
    assert.ok(await footer.locator('img').evaluate(img => img.naturalWidth > 0));
    assert.ok(await belt.isVisible());
    assert.ok(await footer.locator('a[href="/things/knit-quater-zip"]').isHidden());
    const box = await belt.boundingBox();
    const x = box.x + box.width / 2;
    const y = before.y + before.height - 40;
    assert.deepEqual(requests, []);
    if (mobile) {
      await page.touchscreen.tap(x, y);
    } else {
      await page.mouse.move(x, y);
      await page.mouse.move(x, before.y);
      await page.waitForTimeout(120);
      assert.deepEqual(requests, [], 'A fly-by must not prefetch the route or artwork');

      // A late decode must not revive an abandoned hover.
      let release;
      const pending = new Promise(resolve => { release = resolve; });
      const file = '/things/hover/desktop-belt.webp';
      await page.route('**' + file, async route => { await pending; await route.continue(); });
      const start = page.waitForRequest('**' + file);
      const end = page.waitForResponse('**' + file);
      await page.mouse.move(x, y);
      await start;
      await page.mouse.move(x, before.y);
      release();
      await end;
      await page.waitForTimeout(120);
      assert.equal(await belt.getAttribute('data-active'), null);
      assert.deepEqual(requests, [file]);
      await page.unroute('**' + file);
      await page.mouse.move(x, y);
      await footer.locator('a[data-active]').waitFor();
      const spring = await belt.evaluate(link => getComputedStyle(link.firstElementChild).transitionDuration);
      assert.equal(spring.split(',')[0], '0.48s');
      const lift = () => belt.evaluate(link =>
        -new DOMMatrix(getComputedStyle(link.firstElementChild).transform).m42);
      await page.waitForTimeout(90);
      assert.ok(await lift() > 0);
      await page.mouse.move(x, before.y);
      await page.waitForTimeout(180);
      assert.equal(Math.abs(await lift()), 0);
      assert.deepEqual(await footer.boundingBox(), before);
      assert.ok(requests.every(path => path === file));
      await page.mouse.click(x, y);
    }
    await page.waitForURL('**/things/belt');
    await page.locator('[data-item-layer]').waitFor();
    await page.goBack();
    await belt.waitFor();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await belt.focus();
    assert.equal(await belt.evaluate(el => getComputedStyle(el.firstElementChild).transform), 'none');
    await page.keyboard.press('Enter');
    await page.waitForURL('**/things/belt');
    await page.close();
    console.log(width, 'footer hit testing, navigation, Back and keyboard passed');
  }

  // The rotated bottom edge must stay below the fold even where the
  // desktop poster shrinks to 165px and the lift is still 26px.
  const edges = await browser.newPage();
  await edges.goto(base + '/things');
  await edges.addStyleTag({ content: 'footer a > span { transition: none !important }' });
  for (const width of [700, 701, 768, 845, 1024, 1440, 1920]) {
    await edges.setViewportSize({ width, height: 844 });
    const gaps = await edges.locator('footer:has(picture)').evaluate(footer => {
      const bottom = footer.getBoundingClientRect().bottom;
      const clipped = [];
      for (const link of footer.querySelectorAll('a')) {
        if (!link.offsetWidth) continue;
        link.dataset.active = 'true';
        const paper = link.firstElementChild;
        const matrix = new DOMMatrix(getComputedStyle(paper).transform);
        const upperCorner = paper.getBoundingClientRect().bottom - Math.abs(matrix.b) * paper.offsetWidth;
        if (upperCorner < bottom + 1) clipped.push(link.pathname);
        delete link.dataset.active;
      }
      return clipped;
    });
    assert.deepEqual(gaps, [], `Exposed cutout edges at ${width}px`);
  }
  await edges.close();

  for (const mode of ['blocked', 'saveData', 'noJS']) {
    const page = await browser.newPage({ javaScriptEnabled: mode !== 'noJS', viewport: {width: 1920, height: 844} });
    if (mode === 'saveData') await page.addInitScript(() => {
      Object.defineProperty(navigator.connection, 'saveData', { value: true });
    });
    let attempts = 0;
    await page.route('**/things/hover/*', route => { attempts++; return route.abort(); });
    await page.goto(base + '/things');
    await page.mouse.move(1100, 804);
    await page.waitForTimeout(300);
    assert.equal(attempts, mode === 'blocked' ? 1 : 0);
    await page.mouse.click(1100, 804);
    await page.waitForURL('**/things/belt');
    console.log(mode, 'fallback passed');
    await page.close();
  }
} finally {
  await browser.close();
}
