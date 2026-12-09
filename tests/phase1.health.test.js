const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { formatNairobi, parsePagination, toMysqlUtcDatetime } = require('../src/utils/dates');
const { requireFields, parsePositiveInt } = require('../src/middleware/validate');

test('date helpers store UTC and render Africa/Nairobi consistently', () => {
  const utc = toMysqlUtcDatetime('2026-12-09T10:30:00Z');
  assert.equal(utc, '2026-12-09 10:30:00');
  const nairobi = formatNairobi(utc);
  assert.match(nairobi, /13:30/);
});

test('pagination normalizes invalid bounds', () => {
  assert.deepEqual(parsePagination({ page: '-2', limit: '999' }), {
    page: 1,
    limit: 100,
    offset: 0
  });
  assert.deepEqual(parsePagination({ page: '3', limit: '20' }), {
    page: 3,
    limit: 20,
    offset: 40
  });
});

test('validation helpers enforce required fields and positive integer ids', () => {
  assert.equal(parsePositiveInt('42', 'countyId'), 42);
  assert.throws(() => parsePositiveInt('abc', 'countyId'), /positive integer/);
  assert.throws(() => parsePositiveInt('0', 'countyId'), /positive integer/);

  let receivedErr = null;
  const mw = requireFields(['email', 'full_name']);
  mw({ body: { email: 'a@b.com', full_name: '   ' } }, {}, (err) => {
    receivedErr = err;
  });
  assert.equal(receivedErr.statusCode, 422);
  assert.equal(receivedErr.code, 'VALIDATION_ERROR');
});

test('Express app serves home page and structured 404 JSON envelope', async () => {
  const app = createApp();
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    const homeHtml = await homeRes.text();
    assert.match(homeHtml, /Grant Implementation/);

    const missingApiRes = await fetch(`${baseUrl}/api/v1/does-not-exist`);
    assert.equal(missingApiRes.status, 404);
    const missingBody = await missingApiRes.json();
    assert.equal(missingBody.success, false);
    assert.equal(missingBody.error.code, 'NOT_FOUND');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
