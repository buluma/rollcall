'use strict';

const config = require('./config');

// Minimal logger so this package has no hard dependency on a host app's
// logging setup. A host app can ignore this and read rollcallIndexer's return
// values / getStatus() instead, or monkey-patch console as needed.

function log(level, msg) {
    if (config.LOG_FORMAT === 'json') {
        const payload = {
            time: new Date().toISOString(),
            level,
            msg: msg instanceof Error ? msg.message : msg,
        };
        if (msg instanceof Error && msg.stack) payload.stack = msg.stack;
        console.log(JSON.stringify(payload));
        return;
    }
    const text = msg instanceof Error ? msg.stack || msg.message : msg;
    console.log(`[rollcall] ${level.toUpperCase()} ${text}`);
}

module.exports = {
    info: (msg) => log('info', msg),
    warn: (msg) => log('warn', msg),
    error: (msg) => log('error', msg),
};
