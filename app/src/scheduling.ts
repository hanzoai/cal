/**
 * Core scheduling utility functions for cal.hanzo.ai
 * Handles robust timezone conversion, double-booking prevention, and /v1/calendar flow validation.
 */

export interface BookingSlot {
  uid?: string;
  start: string; // ISO 8601 string
  end: string;   // ISO 8601 string
  status?: 'confirmed' | 'cancelled' | 'pending';
  title?: string;
}

export interface AvailabilityCheckOptions {
  bufferMinutes?: number;
}

/**
 * Format and convert an ISO date-time into a target IANA timezone.
 */
export function convertTimezone(
  isoDateTime: string,
  targetTimezone: string,
  locale = 'en-US'
): { formatted: string; date: string; time: string; timeZoneName: string } {
  const d = new Date(isoDateTime);
  if (isNaN(d.getTime())) {
    throw new Error(`Invalid date format: ${isoDateTime}`);
  }

  const formatter = new Intl.DateTimeFormat(locale, {
    timeZone: targetTimezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  });

  const parts = formatter.formatToParts(d);
  const partMap: Record<string, string> = {};
  for (const p of parts) {
    partMap[p.type] = p.value;
  }

  const date = `${partMap.year}-${partMap.month}-${partMap.day}`;
  const time = `${partMap.hour}:${partMap.minute}:${partMap.second}`;
  const timeZoneName = partMap.timeZoneName || targetTimezone;

  return {
    formatted: `${date} ${time} ${timeZoneName}`,
    date,
    time,
    timeZoneName,
  };
}

/**
 * Check if a requested slot is available given existing bookings and optional buffer minutes.
 * Returns true if available, false if a conflict exists.
 */
export function isSlotAvailable(
  existingBookings: BookingSlot[],
  candidate: { start: string; end: string },
  options: AvailabilityCheckOptions = {}
): { available: boolean; conflictReason?: string; conflictingBooking?: BookingSlot } {
  const candStart = new Date(candidate.start).getTime();
  const candEnd = new Date(candidate.end).getTime();

  if (isNaN(candStart) || isNaN(candEnd)) {
    throw new Error('Invalid candidate start or end date');
  }

  if (candStart >= candEnd) {
    return {
      available: false,
      conflictReason: 'Candidate start time must precede end time',
    };
  }

  const bufferMs = (options.bufferMinutes ?? 0) * 60 * 1000;

  for (const booking of existingBookings) {
    // Cancelled bookings do not reserve slots
    if (booking.status === 'cancelled') {
      continue;
    }

    const bStart = new Date(booking.start).getTime();
    const bEnd = new Date(booking.end).getTime();

    if (isNaN(bStart) || isNaN(bEnd)) {
      continue;
    }

    // Apply buffer around existing bookings
    const effectiveStart = bStart - bufferMs;
    const effectiveEnd = bEnd + bufferMs;

    // Overlap condition: startA < endB && startB < endA
    if (candStart < effectiveEnd && effectiveStart < candEnd) {
      return {
        available: false,
        conflictReason: `Slot conflicts with existing booking ${booking.uid || 'unknown'} (with ${options.bufferMinutes || 0}m buffer)`,
        conflictingBooking: booking,
      };
    }
  }

  return { available: true };
}

/**
 * Helper to simulate the /v1/calendar event booking lifecycle:
 * create -> book -> prevent double-booking -> cancel -> rebook.
 */
export class CalendarBookingManager {
  private bookings: Map<string, BookingSlot> = new Map();

  bookSlot(slot: BookingSlot, bufferMinutes = 0): BookingSlot {
    const active = Array.from(this.bookings.values());
    const check = isSlotAvailable(active, { start: slot.start, end: slot.end }, { bufferMinutes });
    if (!check.available) {
      throw new Error(`Double-booking prevented: ${check.conflictReason}`);
    }
    const uid = slot.uid || `bkg_${Math.random().toString(36).substring(2, 10)}`;
    const record: BookingSlot = {
      ...slot,
      uid,
      status: 'confirmed',
    };
    this.bookings.set(uid, record);
    return record;
  }

  cancelSlot(uid: string): boolean {
    const booking = this.bookings.get(uid);
    if (!booking) return false;
    booking.status = 'cancelled';
    this.bookings.set(uid, booking);
    return true;
  }

  getBooking(uid: string): BookingSlot | undefined {
    return this.bookings.get(uid);
  }

  getActiveBookings(): BookingSlot[] {
    return Array.from(this.bookings.values()).filter((b) => b.status !== 'cancelled');
  }
}
