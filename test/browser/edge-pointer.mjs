// Optional integrated test: build assets/app.html first. IRIS_PLAYWRIGHT and
// IRIS_CHROMIUM have the same meaning as in edge-gallery.mjs.
import assert from "node:assert/strict";
import { runQueueTest } from "./queue-fixture.mjs";

await runQueueTest(async ({ page, f, mouse, tiles, rail, grid, paint, move, cards, order, ids, selected, expected, delivered }) => {
  // Start on real whitespace between cards. Drag backwards across #2 and #1,
  // then pick up #2: the batch must still be in visual order, in one send.
  await paint();
  const second = tiles.nth(1).locator(".tile-open");
  const a = await tiles.nth(1).boundingBox(), b = await tiles.nth(2).boundingBox();
  assert.equal(a.y, b.y);
  await mouse.move((a.x + a.width + b.x) / 2, a.y + a.height * .65);
  await mouse.down();
  await move(tiles.first(), .4, .35);
  await f.waitForSelector(".pointer-marquee");
  await mouse.up();
  await f.waitForSelector(".pointer-marquee", { state: "detached" });
  // A browser text selection here would hijack the next image drag.
  assert.ok(await f.evaluate(() => getSelection().isCollapsed));
  assert.deepEqual(await selected(), ids.slice(0, 2));
  assert.equal(await cards(rail).count(), 0);

  // Escape restores the committed selection, even after the physical release
  // generates a compatibility click on the blank grid.
  const left = await tiles.nth(1).boundingBox(), right = await tiles.nth(2).boundingBox();
  await mouse.move((left.x + left.width + right.x) / 2, right.y + right.height * .55);
  await mouse.down();
  await move(tiles.nth(2), .6, .3);
  await f.waitForSelector(".pointer-marquee");
  await paint();
  assert.deepEqual(await selected(), [ids[2]]);
  await page.keyboard.press("Escape");
  await f.waitForSelector(".pointer-marquee", { state: "detached" });
  await mouse.up();
  assert.deepEqual(await selected(), ids.slice(0, 2));

  await second.hover();
  await f.waitForSelector(".hover-preview canvas");
  await f.evaluate(() => {
    // Check every frame, including active target hover and the first delivery.
    const samples = window.positions = [];
    function sample() {
      const root = document.querySelector("#capture"), capture = root.getBoundingClientRect();
      const stage = root.classList.contains("capture-drop-active") ? "over" :
        root.dataset.queued === "true" ? "queued" : "compact";
      samples.push([stage, capture.top, capture.height, document.querySelector("#gallery").getBoundingClientRect().top]);
      window.sampling = requestAnimationFrame(sample);
    }
    sample();
  });
  await mouse.down();
  await move(tiles.first().locator(".tile-open"));
  await f.waitForSelector(".queue-drag-ghost");
  assert.equal(await f.textContent(".queue-drag-ghost"), "×2");
  await page.waitForTimeout(500); // exceed the 400ms hover dwell
  assert.equal(await f.locator(".hover-preview").count(), 0);
  await move(f.locator("#capture"));
  await f.waitForSelector("#capture.capture-drop-active");
  await paint();
  assert.equal(await cards(rail).count(), 0, "hover queued the batch before release");
  await mouse.up();
  expected.push(...ids.slice(0, 2));
  await delivered();
  assert.deepEqual(await selected(), expected, "drop collapsed the selection");
  const positions = await f.evaluate(() => { cancelAnimationFrame(window.sampling); return window.positions; });
  const phases = positions.map(([stage]) => stage);
  assert.deepEqual(phases.filter((stage, i) => stage !== phases[i - 1]), ["compact", "over", "queued"]);
  const [, top, , galleryTop] = positions[0];
  for (const [stage, ...geometry] of positions) {
    const height = stage === "queued" ? 216 : 44;
    assert.deepEqual(geometry, [top, height, galleryTop + height - 44], "capture/gallery jitter: " + stage);
  }

  for (let i = 2; i < 8; i++) {
    await tiles.nth(i).hover();
    await tiles.nth(i).locator(".tile-queue").click();
    expected.push(ids[i]);
    await delivered();
  }
  const original = await order(rail);
  const instances = new Map(original.map(([id, sha]) => [sha, id]));
  assert.equal(new Set(instances.values()).size, 8);
  async function reorder(parent, from, to) {
    const source = cards(parent).nth(from), target = cards(parent).nth(to);
    const layer = parent === grid ? f.locator(".queue-dialog[open]") : f.locator("body");
    await mouse.move(1, 1); // ensure a fresh pointerenter even after resizing the dialog
    await source.locator(".queue-open").hover();
    await layer.locator(".hover-preview canvas").waitFor(); // suppression released
    await mouse.down();
    if (parent === rail) {
      const box = await rail.boundingBox();
      await mouse.move(box.x + box.width - 3, box.y + box.height * .7, { steps: 8 });
      await f.waitForFunction(() => {
        const r = document.querySelector(".queue-rail");
        return r.scrollLeft > 0 && r.scrollLeft + r.clientWidth >= r.scrollWidth - 1;
      });
    }
    await move(target, from < to ? .7 : .3);
    await layer.locator(".queue-drag-ghost").waitFor();
    await layer.locator(".queue-drop-indicator").waitFor();
    assert.ok(await source.evaluate(el => el.classList.contains("is-dragging")));
    assert.equal(await f.locator(".hover-preview").count(), 0);
    await mouse.up();
    expected.splice(to, 0, ...expected.splice(from, 1));
    const snapshot = await delivered();
    assert.deepEqual(snapshot.map(([id]) => id), expected.map(sha => instances.get(sha)));
    if (parent === grid) assert.deepEqual(await order(grid), snapshot);
  }
  await rail.evaluate(el => { el.scrollLeft = 0; });
  await paint();
  await reorder(rail, 0, 7);
  await f.click(".capture-action[aria-haspopup=dialog]");
  await grid.waitFor();
  for (const [width, columns, from, to] of [[980, 4, 7, 0], [480, 2, 0, 7]]) {
    await page.setViewportSize({ width, height: 1080 });
    await paint();
    assert.deepEqual(await order(grid), await order(rail));
    assert.equal(await grid.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length), columns);
    await reorder(grid, from, to);
  }
});
console.log("Passed: marquee, batch drop, stable drag (44→216 only on drop), 8-card rail, 4/2-column dialog, hover, 0 HTTP, 0 storage");
