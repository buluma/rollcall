'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { groupShots } = require('./similarShotGroups');
parentPort.postMessage(groupShots(workerData.files, workerData.threshold));
