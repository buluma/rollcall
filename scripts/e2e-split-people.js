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
    const face = (id) => ({ id, cropUrl: '/favicon.svg' });
    const ids = (prefix, count) => Array.from({ length: count }, (_, i) => face(`${prefix}${i}`));
    let faces = [...ids('main', 4), ...ids('ann', 3), ...ids('side', 2)];
    let kept = [];
    let files = [];
    let status = 200;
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
            ? { faces: faces.length, kept, main: { count: 4, examples: ids('main', 3) }, looks }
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
