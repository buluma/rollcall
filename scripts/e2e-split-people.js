'use strict';
/* global window */
const assert = require('assert');

// RC-152: groups of a person's faces that may be someone else are shown with
// why, and move only after a confirmation, minus the faces left out.
async function runSplitPeopleScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    // Faces 0 and 1 of a group share a file.
    const fileOf = (id) => `/media-files/${id.replace(/1$/, '0')}.jpg`;
    const face = (id) => ({ id, cropUrl: '/favicon.svg', mediaUrl: fileOf(id) });
    const ids = (prefix, count) => Array.from({ length: count }, (_, i) => face(`${prefix}${i}`));
    let faces = [...ids('main', 4), ...ids('ann', 3), ...ids('side', 2)];
    let kept = [];
    let files = [];
    let status = 200;
    let dropped = 0;
    const has = (prefix) => faces.filter(({ id }) => id.startsWith(prefix));
    await page.route(/\/api\/media\/persons\/p1(\?|$)/, async (route) => {
      const { searchParams } = new URL(route.request().url());
      const offset = Number(searchParams.get('offset'));
      if (offset) await new Promise((resolve) => setTimeout(resolve, 300));
      return route.fulfill({
        json: {
          id: 'p1',
          name: 'Alice',
          count: faces.length,
          confidence: 4 / 9,
          ...(offset === 0 && { faces }),
          files: files.slice(offset, offset + Number(searchParams.get('limit'))),
          total: files.length,
          tags: [],
        },
      });
    });
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [{ id: 'p2', name: 'Bob', count: 4 }] } }),
    );
    await page.route('**/api/media/persons/p1/split-suggestions', (route) => {
      const looks = [
        { distance: 1.312, spread: 0.7, maybeSame: false, files: 3, manual: 1, faces: has('ann') },
        { distance: 0.94, spread: 0.5, maybeSame: true, files: 1, manual: 0, faces: has('side') },
      ].filter((look) => look.faces.length > 1 && !kept.includes(look.faces[0].id));
      return route.fulfill({
        status,
        json:
          status === 200
            ? {
                faces: faces.length,
                dropped,
                kept,
                main: { count: 4, examples: ids('main', 3) },
                looks,
                media: [...new Set(looks.flatMap((look) => look.faces.map((f) => f.mediaUrl)))].map(
                  (url) => ({
                    url,
                    type: 'image',
                    ...(url.includes('ann0') && { vaultId: 'v1' }),
                  }),
                ),
              }
            : { error: 'index busy' },
      });
    });
    const splits = [];
    let refuse = true;
    await page.route('**/api/media/persons/p1/split', (route) => {
      const body = route.request().postDataJSON();
      splits.push(body);
      if (refuse) {
        refuse = false;
        return route.fulfill({ status: 409, json: { error: 'These faces have changed' } });
      }
      faces = faces.filter(({ id }) => !body.faceIds.includes(id));
      const person = body.personId ? { id: 'p2', name: 'Bob' } : { id: 'p3', name: body.name };
      return route.fulfill({ status: 201, json: { person, moved: body.faceIds.length } });
    });
    await page.route('**/api/media/persons/p1/keep-faces', (route) => {
      const { faceIds, keep } = route.request().postDataJSON();
      kept = keep ? [...kept, ...faceIds] : kept.filter((id) => !faceIds.includes(id));
      return route.fulfill({ json: { success: true } });
    });
    const confirms = [];
    let accept = false;
    page.on('dialog', (dialog) => {
      confirms.push(dialog.message());
      return accept ? dialog.accept() : dialog.dismiss();
    });

    await page.goto(`${baseUrl}/person/p1#person-face-review`);
    const panel = page.getByRole('region', { name: 'Possible other people' });
    const ann = panel.getByRole('article', { name: 'Group of 3 faces' });
    const side = panel.getByRole('article', { name: 'Group of 2 faces' });
    await ann.getByText('3 faces in 3 files · looks like someone else').waitFor();
    await page.getByText('9 detected faces · 44% look alike').waitFor();
    await ann.getByText('1.31 from the largest group', { exact: false }).waitFor();
    await ann.getByText('1 of these was moved or merged here by hand.', { exact: false }).waitFor();
    await side.getByText('may be the same person at another angle', { exact: false }).waitFor();

    // Leaving a face out, and saying no: nothing is sent.
    await ann.getByRole('button', { name: 'Include this face' }).nth(1).click();
    await ann.getByRole('combobox', { name: 'Who is in this group' }).fill('Ann');
    const move = ann.getByRole('button', { name: 'Move 2 faces to new person Ann' });
    await move.click();
    assert.deepEqual(confirms, [
      'Move 2 faces from Alice to a new person called Ann? They stay there on later scans.',
    ]);
    assert.deepEqual(splits, []);

    // A refusal is shown and keeps the group as it was.
    accept = true;
    await move.click();
    await page.getByRole('alert').getByText('These faces have changed').waitFor();
    await move.click();
    await page.getByText('Moved 2 faces to Ann.').waitFor();
    assert.deepEqual(splits.at(-1), { faceIds: ['ann0', 'ann2'], name: 'Ann' });
    assert.equal(
      await page.getByRole('link', { name: 'Ann', exact: true }).getAttribute('href'),
      '/person/p3',
    );
    await ann.waitFor({ state: 'detached' });

    // "They belong here" hides a group, and can be taken back.
    await side.getByRole('button', { name: 'They belong here' }).click();
    await side.waitFor({ state: 'detached' });
    await panel.getByText('You confirmed that 2 faces', { exact: false }).waitFor();
    await panel.getByRole('button', { name: 'Check them again' }).click();

    // An existing person is offered by name.
    const who = side.getByRole('combobox', { name: 'Who is in this group' });
    await who.fill('bob');
    await side.getByRole('button', { name: 'Move 2 faces to Bob' }).click();
    await page.getByText('Moved 2 faces to Bob.').waitFor();
    assert.match(confirms.at(-1), /^Move 2 faces from Alice to Bob, who is already in Rollcall\?/);
    assert.deepEqual(splits.at(-1), { faceIds: ['side0', 'side1'], personId: 'p2' });
    await panel.waitFor({ state: 'detached' });

    // Deleting a group counts its files, not its faces, and says where they go.
    faces = [...ids('main', 4), ...ids('ann', 3)];
    dropped = 20;
    const deletes = [];
    let keepOnDisk = [];
    await page.route('**/api/media/batch', (route) => {
      const { urls } = route.request().postDataJSON();
      deletes.push(urls);
      const results = urls.map((url) => ({ url, ok: !keepOnDisk.includes(url) }));
      const gone = results.filter(({ ok }) => ok).map(({ url }) => url);
      faces = faces.filter(({ mediaUrl }) => !gone.includes(mediaUrl));
      return route.fulfill({ json: { ok: true, deleted: gone.length, results } });
    });
    await page.reload();
    await panel
      .getByText('so a group can have more files than it shows', { exact: false })
      .waitFor();
    await ann.getByRole('button', { name: 'View 2 files' }).click();
    const viewer = page.getByRole('dialog').first();
    await viewer.waitFor();
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });

    // One left out changes the count only when its file has no other face.
    const include = ann.getByRole('button', { name: 'Include this face' });
    await include.nth(2).click();
    await ann.getByRole('button', { name: 'Delete 1 file' }).waitFor();
    await include.nth(2).click();
    await include.nth(1).click();
    accept = false;
    const remove = ann.getByRole('button', { name: 'Delete 2 files' });
    await remove.click();
    assert.equal(
      confirms.at(-1),
      'Delete 2 files of Alice with 2 faces of this group? 1 face you left out is in them too. 1 from the Vault goes to its trash and can be restored. The other 1 is removed from disk, which cannot be undone.',
    );
    assert.deepEqual(deletes, []);

    // What could not be deleted is said, and stays after the page has refreshed.
    accept = true;
    keepOnDisk = [fileOf('ann0')];
    await remove.click();
    await page.getByText('Deleted 1 file.').waitFor();
    await page.getByText('6 detected faces').waitFor();
    await page
      .getByRole('alert')
      .getByText('1 file could not be deleted and stays here.')
      .waitFor();
    keepOnDisk = [];
    const pair = panel.getByRole('article', { name: 'Group of 2 faces' });
    await pair.getByRole('button', { name: 'Delete 1 file' }).click();
    await panel.waitFor({ state: 'detached' });
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.deepEqual(deletes, [[fileOf('ann0'), fileOf('ann2')], [fileOf('ann0')]]);
    dropped = 0;

    // With many files still loading above it, the section stays in view.
    files = Array.from({ length: 700 }, (_, i) => ({
      url: `/media-files/${i}.jpg`,
      type: 'image',
    }));
    faces = [...ids('main', 4), ...ids('ann', 3)];
    await page.reload();
    await ann.waitFor();
    await page.getByText('700 media', { exact: false }).waitFor();
    await page.waitForTimeout(500);
    const top = (await panel.boundingBox()).y;
    assert.ok(top > 0 && top < 400, `suggestions should stay in view, but start at ${top}`);

    // Someone who scrolls away meanwhile is left alone.
    await page.reload();
    await ann.waitFor();
    await page.mouse.wheel(0, -100000);
    await page.getByText('700 media', { exact: false }).waitFor();
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => window.scrollY), 0);

    status = 500;
    await page.reload();
    await page.getByText('Could not look for other people: index busy').waitFor();
    await page.locator('.face-review-card').first().waitFor();
  } finally {
    await context.close();
  }
}
module.exports = { runSplitPeopleScenarios };
