'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { groupShots } = require('./similarShotGroups');
const { findCandidates, verifyPairs } = require('./editedCopyMatch');

const report = (done) => parentPort.postMessage({ progress: done });
const tasks = {
  group: ({ files, threshold }) => groupShots(files, threshold),
  candidates: ({ vectors, types }) => findCandidates(vectors, types, report),
  verify: ({ previews, pairs }) => verifyPairs(previews, pairs, report),
};
parentPort.postMessage({ result: tasks[workerData.task](workerData) });
