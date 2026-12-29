'use strict';

// Suggests which photo of a similar-shots group to keep, and remembers the
// user's own choice (RC-158). It only advises: no file is ever changed, moved
// or marked for deletion here.

const fs = require('fs');
const path = require('path');
const store = require('./sqliteStore');
const vaultStore = require('./vaultStore');
const { signature } = require('./similarShots');
const { SCORING_VERSION } = require('./imageQuality');

const SCORES = 'similar-shots-scores';
const CHOICES = 'similar-shots-keepers';

// PROVISIONAL: both gaps were read off the 40 pairs of photos they were then
// checked against (RC-157), so they need testing on others. There, sharpness
// gaps of 0.2 or more agreed with the user in 8 pairs and disagreed in none;
// smaller ones agreed in 5 of 9, which is chance. Exposure gaps of 0.15 or more
// agreed in 8 and disagreed in 1. Noise was chance as well, and composition and
// the face score are unproven, so none of those count.
const SHARPNESS_GAP = 0.2;
const EXPOSURE_GAP = 0.15;
// A face's `clearance` below which it counts as cut off: closer to the edge
// than 2% of its own size. A cut-off face's box ends at the edge or past it,
// but rounding can leave it just inside.
const MIN_CLEARANCE = 0.2;

// What decides, most important first. Each step keeps the photos that are less
// than `gap` behind the best one left. Comparing with the best, not in pairs,
// makes the result independent of the order of the photos.
const STEPS = [
  {
    measure: ({ face }) => face.faces.length,
    gap: 1,
    one: 'shows fewer faces',
    many: 'show fewer faces',
  },
  {
    measure: ({ face }) => face.faces.filter((f) => f.clearance >= MIN_CLEARANCE).length,
    gap: 1,
    one: 'cuts off more faces',
    many: 'cut off more faces',
  },
  {
    measure: ({ sharpness }) => sharpness.score,
    gap: SHARPNESS_GAP,
    one: 'is clearly less sharp',
    many: 'are clearly less sharp',
  },
  {
    measure: ({ exposure }) => exposure.score,
    gap: EXPOSURE_GAP,
    one: 'is clearly worse exposed',
    many: 'are clearly worse exposed',
  },
];

function explain(dropped) {
  const total = dropped.reduce((sum, { count }) => sum + count, 0);
  if (!total) return 'No clear difference in faces, sharpness or exposure.';
  if (total === 1) return `The other photo ${dropped[0].step.one}.`;
  if (dropped.length === 1) return `The other ${total} photos ${dropped[0].step.many}.`;
  const parts = dropped.map(({ count, step }) => `${count} ${count === 1 ? step.one : step.many}`);
  return `Of the other photos, ${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}.`;
}

/** The photo to keep out of `photos` ({ url, score }), or those too close to call. */
function recommend(photos) {
  let left = photos;
  const dropped = [];
  for (const step of STEPS) {
    const best = Math.max(...left.map(({ score }) => step.measure(score)));
    const kept = left.filter(({ score }) => best - step.measure(score) < step.gap);
    if (kept.length < left.length) dropped.push({ step, count: left.length - kept.length });
    left = kept;
  }
  const reason = explain(dropped);
  if (left.length === 1) return { state: 'recommended', url: left[0].url, reason };
  return { state: 'tie', tied: left.map(({ url }) => url).sort(), reason };
}

/**
 * The files of a group that are frames of the burst. Cropped, mirrored and
 * edited copies show a frame that is already there, and videos are not photos.
 */
function shotsOf(group) {
  return group.files.filter(({ type, match }) => type === 'image' && !match);
}

function createBurstKeeper({ mediaDataDir, scoreImage, version = SCORING_VERSION }) {
  const rootDir = () => fs.realpathSync(mediaDataDir);

  /** Where a photo is, or null when it is gone or outside the library. */
  function locate(root, url) {
    const rel = vaultStore.relFromUrl(url);
    if (!rel) return null;
    const file = path.join(root, rel);
    try {
      return fs.realpathSync(file).startsWith(root + path.sep) ? file : null;
    } catch {
      return null;
    }
  }

  function readScore(file) {
    const saved = store.get(SCORES, file);
    const isFresh = saved?.version === version && saved.signature === signature(fs.statSync(file));
    return isFresh ? saved.score : null;
  }

  // One photo at a time over all groups and tabs: the live server is small.
  let queue = Promise.resolve();
  function scoreInTurn(file) {
    const turn = queue.then(async () => {
      if (readScore(file)) return;
      const before = signature(fs.statSync(file));
      const score = await scoreImage(file);
      if (signature(fs.statSync(file)) !== before)
        throw new Error('a photo changed while it was being compared');
      store.set(SCORES, { version, signature: before, score }, file);
    });
    queue = turn.catch(() => {});
    return turn;
  }

  /**
   * Scores the next photo of the group that has no score yet, and gives the
   * result once all have one. A caller repeats this while the state is
   * 'comparing', so work stops when nobody waits for it. Throws when a photo
   * could not be scored, which says nothing about its quality or faces.
   */
  async function compare(group) {
    const root = rootDir();
    const photos = shotsOf(group)
      .map(({ url }) => ({ url, file: locate(root, url) }))
      .filter(({ file }) => file);
    if (photos.length < 2) return { state: 'nothing-to-compare' };
    const next = photos.find(({ file }) => !readScore(file));
    if (next) await scoreInTurn(next.file);
    const scored = photos
      .map(({ url, file }) => ({ url, score: readScore(file) }))
      .filter(({ score }) => score);
    if (scored.length < photos.length)
      return { state: 'comparing', done: scored.length, total: photos.length };
    return recommend(scored);
  }

  /**
   * Adds `keeper` to the groups the user has chosen a photo in: its url, and how
   * many photos the group has now that were not there to choose from. Choices
   * are kept per photo, since a new scan can change a group: one counts while its
   * photo is a shot of the group, and the latest does if there are several.
   */
  function withChoices(groups) {
    const root = rootDir();
    const choices = store.get(CHOICES, root);
    if (!choices) return groups;
    return groups.map((group) => {
      const shots = shotsOf(group);
      const [chosen] = shots
        .filter(({ url }) => choices[url] && locate(root, url))
        .sort((a, b) => choices[b.url].chosenAt - choices[a.url].chosenAt);
      if (!chosen) return group;
      const { from } = choices[chosen.url];
      const added = shots.filter(({ url }) => !from.includes(url)).length;
      return { ...group, keeper: { url: chosen.url, added } };
    });
  }

  /** Makes `url` the group's keeper, or with `keep` false clears the choice. */
  function choose(group, url, keep) {
    const root = rootDir();
    const shots = shotsOf(group).map((file) => file.url);
    if (!shots.includes(url)) return false;
    const choices = { ...store.get(CHOICES, root) };
    for (const file of group.files) delete choices[file.url];
    if (keep) choices[url] = { from: shots, chosenAt: Date.now() };
    store.set(CHOICES, choices, root);
    return true;
  }

  return { compare, withChoices, choose };
}

module.exports = { createBurstKeeper, recommend };
