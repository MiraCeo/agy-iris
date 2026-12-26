// Run against the shipped bundle with the same offline host as edge-pointer.
import assert from "node:assert/strict";
import { runQueueTest } from "./queue-fixture.mjs";

await runQueueTest(async ({ page, f, mouse, tiles, rail, move, cards, ids, expected, delivered }) => {
  const strip = cards(rail);
  let revision = 0;
  async function checkWarm(count, state) {
    await page.waitForFunction(n => window.warm.length >= n, count);
    const badges = rail.locator(state === "cold" ? ".queue-retry-warm:visible" : `.queue-warm[data-state=${state}]:visible`);
    await badges.nth(expected.length - 1).waitFor();
    const { warm, draft } = await page.evaluate(() => ({ warm: window.warm, draft: window.draft }));
    assert.equal(warm.length, count);
    const call = warm.at(-1);
    assert.equal(call.waitForResult, true);
    assert.ok(call.revision > revision);
    revision = call.revision;
    assert.deepEqual(call.items, expected.map(sha256 => ({ sha256, region: null, attempt: revision })));
    if (expected.length === 2) {
      assert.ok(draft[0].text.endsWith(`iris_sheet refs=${JSON.stringify(expected)} grid="pack"`));
      assert.ok(draft[1].text.endsWith(`\nref=${expected[1]}`));
    }
  }
  async function add(i) {
    await tiles.nth(i).hover();
    await tiles.nth(i).locator(".tile-queue").click();
    expected.push(ids[i]);
    return delivered();
  }

  await add(0);
  await checkWarm(1, "direct");
  const pair = await add(1);
  await checkWarm(2, "cold");

  // Retrying the follower warms both members in one request, without a new draft.
  await page.evaluate(() => { window.acceptRetry = true; });
  await strip.last().locator(".queue-retry-warm").click();
  await checkWarm(3, "ready");
  assert.equal(await page.evaluate(() => window.sends.length), 2);

  // A real drop reverses both the recommendation and the group's attempt tuple.
  await strip.last().locator(".queue-open").hover();
  await mouse.down();
  await move(strip.first(), .3);
  await f.locator(".queue-drop-indicator").waitFor();
  await mouse.up();
  expected.reverse();
  const reversed = await delivered();
  assert.deepEqual(reversed.map(([id]) => id), pair.map(([id]) => id).reverse());
  await checkWarm(4, "ready");
}, { prewarm: true });

console.log("Passed: direct → sheet, one group retry without context update, drag reorder + fresh attempts, 0 HTTP, 0 storage");
