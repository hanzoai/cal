import test from 'node:test';
import assert from 'node:assert/strict';
import {
  convertTimezone,
  isSlotAvailable,
  CalendarBookingManager,
} from '../app/src/scheduling.js';

test('timezone: converts UTC to America/New_York during standard time (EST, UTC-5)', () => {
  const utc = '2026-01-15T15:00:00Z';
  const result = convertTimezone(utc, 'America/New_York');
  assert.equal(result.date, '2026-01-15');
  assert.equal(result.time, '10:00:00');
  assert.match(result.timeZoneName, /EST|GMT-5/i);
});

test('timezone: converts UTC to America/New_York during daylight saving time (EDT, UTC-4)', () => {
  const utc = '2026-07-15T15:00:00Z';
  const result = convertTimezone(utc, 'America/New_York');
  assert.equal(result.date, '2026-07-15');
  assert.equal(result.time, '11:00:00');
  assert.match(result.timeZoneName, /EDT|GMT-4/i);
});

test('timezone: handles cross-day midnight boundary to Asia/Tokyo (UTC+9)', () => {
  const utc = '2026-03-20T22:30:00Z';
  const result = convertTimezone(utc, 'Asia/Tokyo');
  assert.equal(result.date, '2026-03-21');
  assert.equal(result.time, '07:30:00');
});

test('timezone: handles Asia/Ho_Chi_Minh (ICT, UTC+7)', () => {
  const utc = '2026-11-28T02:00:00Z';
  const result = convertTimezone(utc, 'Asia/Ho_Chi_Minh');
  assert.equal(result.date, '2026-11-28');
  assert.equal(result.time, '09:00:00');
});

test('timezone: throws on malformed ISO date string', () => {
  assert.throws(() => convertTimezone('not-a-valid-date', 'UTC'), /Invalid date/);
});

test('double-booking: accepts available slot when no bookings exist', () => {
  const result = isSlotAvailable([], {
    start: '2026-04-10T10:00:00Z',
    end: '2026-04-10T10:30:00Z',
  });
  assert.equal(result.available, true);
});

test('double-booking: detects exact duplicate slot collision', () => {
  const existing = [
    { uid: 'bkg-1', start: '2026-04-10T10:00:00Z', end: '2026-04-10T10:30:00Z', status: 'confirmed' },
  ];
  const result = isSlotAvailable(existing, {
    start: '2026-04-10T10:00:00Z',
    end: '2026-04-10T10:30:00Z',
  });
  assert.equal(result.available, false);
  assert.match(result.conflictReason, /Slot conflicts with existing booking bkg-1/);
});

test('double-booking: detects partial overlap on start', () => {
  const existing = [
    { uid: 'bkg-1', start: '2026-04-10T10:00:00Z', end: '2026-04-10T10:30:00Z', status: 'confirmed' },
  ];
  const result = isSlotAvailable(existing, {
    start: '2026-04-10T09:45:00Z',
    end: '2026-04-10T10:15:00Z',
  });
  assert.equal(result.available, false);
});

test('double-booking: detects partial overlap on end', () => {
  const existing = [
    { uid: 'bkg-1', start: '2026-04-10T10:00:00Z', end: '2026-04-10T10:30:00Z', status: 'confirmed' },
  ];
  const result = isSlotAvailable(existing, {
    start: '2026-04-10T10:15:00Z',
    end: '2026-04-10T10:45:00Z',
  });
  assert.equal(result.available, false);
});

test('double-booking: detects enclosing slot collision', () => {
  const existing = [
    { uid: 'bkg-1', start: '2026-04-10T10:15:00Z', end: '2026-04-10T10:45:00Z', status: 'confirmed' },
  ];
  const result = isSlotAvailable(existing, {
    start: '2026-04-10T10:00:00Z',
    end: '2026-04-10T11:00:00Z',
  });
  assert.equal(result.available, false);
});

test('double-booking: permits back-to-back adjacent slots with zero buffer', () => {
  const existing = [
    { uid: 'bkg-1', start: '2026-04-10T10:00:00Z', end: '2026-04-10T10:30:00Z', status: 'confirmed' },
  ];
  const result = isSlotAvailable(existing, {
    start: '2026-04-10T10:30:00Z',
    end: '2026-04-10T11:00:00Z',
  }, { bufferMinutes: 0 });
  assert.equal(result.available, true);
});

test('double-booking: enforces buffer time before and after bookings', () => {
  const existing = [
    { uid: 'bkg-1', start: '2026-04-10T10:00:00Z', end: '2026-04-10T10:30:00Z', status: 'confirmed' },
  ];
  // 15m buffer requires candidate start >= 10:45:00Z
  const conflictResult = isSlotAvailable(existing, {
    start: '2026-04-10T10:35:00Z',
    end: '2026-04-10T11:00:00Z',
  }, { bufferMinutes: 15 });
  assert.equal(conflictResult.available, false);

  const cleanResult = isSlotAvailable(existing, {
    start: '2026-04-10T10:45:00Z',
    end: '2026-04-10T11:15:00Z',
  }, { bufferMinutes: 15 });
  assert.equal(cleanResult.available, true);
});

test('double-booking: rejects invalid candidate where start >= end', () => {
  const result = isSlotAvailable([], {
    start: '2026-04-10T11:00:00Z',
    end: '2026-04-10T10:00:00Z',
  });
  assert.equal(result.available, false);
  assert.match(result.conflictReason, /start time must precede end time/);
});

test('lifecycle: full create -> book -> cancel -> rebook flow', () => {
  const manager = new CalendarBookingManager();

  // 1. Initial booking succeeds
  const b1 = manager.bookSlot({
    start: '2026-05-01T14:00:00Z',
    end: '2026-05-01T14:45:00Z',
    title: 'Client Demo',
  });
  assert.equal(b1.status, 'confirmed');
  assert.equal(manager.getActiveBookings().length, 1);

  // 2. Attempting to double-book overlapping slot throws
  assert.throws(() => {
    manager.bookSlot({
      start: '2026-05-01T14:30:00Z',
      end: '2026-05-01T15:00:00Z',
      title: 'Second Meeting',
    });
  }, /Double-booking prevented/);

  // 3. Cancelling first booking releases slot
  const cancelled = manager.cancelSlot(b1.uid);
  assert.equal(cancelled, true);
  assert.equal(manager.getActiveBookings().length, 0);

  // 4. Same slot can now be booked without error
  const b2 = manager.bookSlot({
    start: '2026-05-01T14:00:00Z',
    end: '2026-05-01T14:45:00Z',
    title: 'Replacement Meeting',
  });
  assert.equal(b2.status, 'confirmed');
  assert.equal(manager.getActiveBookings().length, 1);
});
