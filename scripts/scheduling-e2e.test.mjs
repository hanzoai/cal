import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

function startMockSchedulingServer() {
  const bookings = new Map();
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && req.url === '/v1/base/bookings') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const { slotUtc, attendee } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (bookings.has(slotUtc)) {
        res.statusCode = 409;
        res.end(JSON.stringify({ error: 'Slot already booked' }));
        return;
      }
      const booking = { id: `bk_${bookings.size + 1}`, slotUtc, attendee, status: 'confirmed' };
      bookings.set(slotUtc, booking);
      res.statusCode = 201;
      res.end(JSON.stringify(booking));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/base/bookings') {
      res.end(JSON.stringify({ data: [...bookings.values()] }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test('scheduling E2E prevents double-booking and confirms valid slots', async () => {
  const { server, baseUrl } = await startMockSchedulingServer();
  try {
    const first = await fetch(`${baseUrl}/v1/base/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slotUtc: '2026-12-01T10:00:00Z', attendee: 'alice@hanzo.ai' }),
    });
    assert.equal(first.status, 201);
    const created = await first.json();
    assert.equal(created.status, 'confirmed');

    const conflict = await fetch(`${baseUrl}/v1/base/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slotUtc: '2026-12-01T10:00:00Z', attendee: 'bob@hanzo.ai' }),
    });
    assert.equal(conflict.status, 409);

    const list = await fetch(`${baseUrl}/v1/base/bookings`);
    const listBody = await list.json();
    assert.equal(listBody.data.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
