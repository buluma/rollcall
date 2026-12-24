'use strict';
function bitCount(value) {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function groupShots(files, threshold) {
  const groups = [];
  let tree;
  for (const original of files) {
    const file = {
      ...original,
      high: parseInt(original.hash.slice(0, 8), 16),
      low: parseInt(original.hash.slice(8), 16),
    };
    const distance = (other) => bitCount(other.high ^ file.high) + bitCount(other.low ^ file.low);
    let best = Infinity;
    const pending = tree ? [tree] : [];
    while (pending.length) {
      const node = pending.pop();
      const delta = distance(node.file);
      if (delta <= threshold && node.file.type === file.type) best = Math.min(best, node.index);
      for (const [edge, child] of node.children) {
        if (edge >= delta - threshold && edge <= delta + threshold) pending.push(child);
      }
    }
    if (Number.isFinite(best)) groups[best].push(file);
    else {
      const node = { file, index: groups.length, children: new Map() };
      groups.push([file]);
      if (!tree) tree = node;
      else {
        let parent = tree;
        while (true) {
          const edge = distance(parent.file);
          if (!parent.children.has(edge)) {
            parent.children.set(edge, node);
            break;
          }
          parent = parent.children.get(edge);
        }
      }
    }
  }
  return groups
    .filter((items) => items.length > 1)
    .map((items) => ({
      files: items.map((file) => ({
        url: file.url,
        type: file.type,
        distance: bitCount(items[0].high ^ file.high) + bitCount(items[0].low ^ file.low),
      })),
    }));
}

module.exports = { groupShots, bitCount };
