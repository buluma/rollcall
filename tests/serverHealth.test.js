'use strict';

const os = require('os');

jest.mock('../lib/sqliteStore', () => ({ isHealthy: () => true }));
jest.mock('../lib/faceSidecarClient', () => ({ health: jest.fn() }));

const faceSidecar = require('../lib/faceSidecarClient');
const { getServerHealth } = require('../lib/serverHealth');

test('a sidecar health check that throws is reported as unhealthy, not as a server error', async () => {
  faceSidecar.health.mockRejectedValue(new Error('connection refused'));
  expect(await getServerHealth(os.tmpdir())).toEqual({
    ok: false,
    checks: {
      server: true,
      mediaDir: true,
      storage: true,
      sidecar: false,
      sidecarError: 'connection refused',
    },
  });
});
