import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mint, resolve } from "../pk";

type EventTypeConfig = {
  id: number;
  slug: string;
  username: string;
  title: string;
  description: string;
  length: number;
  timeZone: string;
  startHour: number;
  endHour: number;
  location: string;
  price: number;
  currency: string;
};

type StoredBooking = {
  uid: string;
  eventTypeSlug: string;
  username: string;
  status: string;
  start: string;
  end: string;
  title: string;
  location: string;
  attendees: { name: string; email: string; timeZone: string }[];
};

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Converts a wall-clock date/time in `timeZone` into a UTC epoch millisecond timestamp. */
function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offsetAt = (ms: number): number => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(new Date(ms));
    const num = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const h = num("hour") === 24 ? 0 : num("hour");
    const asUtc = Date.UTC(num("year"), num("month") - 1, num("day"), h, num("minute"), num("second"));
    return asUtc - ms;
  };
  const first = guess - offsetAt(guess);
  return guess - offsetAt(first);
}

/** Formats a UTC instant as "YYYY-MM-DD" in the given IANA time zone. */
function dayKeyInTimeZone(isoOrMs: string | number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(isoOrMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function createCalendarReferenceServer() {
  const eventTypes = new Map<string, EventTypeConfig>();
  const bookings = new Map<string, StoredBooking>();
  let nextEventId = 1;
  let nextBookingSeq = 1;

  const keyFor = (username: string, slug: string) => `${username}/${slug}`;

  const computeAvailableSlots = (
    event: EventTypeConfig,
    startIso: string,
    endIso: string,
    viewerTz: string,
    nowMs: number,
  ): Record<string, { time: string }[]> => {
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) return {};

    const slotsByDay: Record<string, { time: string }[]> = {};
    const stepMs = event.length * 60_000;

    // Walk UTC calendar days with +-1 day buffer so host time zones on either side of UTC are included.
    const cursor = new Date(startMs - 86_400_000);
    const limitMs = endMs + 86_400_000;

    while (cursor.getTime() <= limitMs) {
      const y = cursor.getUTCFullYear();
      const m = cursor.getUTCMonth() + 1;
      const d = cursor.getUTCDate();

      for (let mins = event.startHour * 60; mins + event.length <= event.endHour * 60; mins += event.length) {
        const slotStartMs = zonedWallClockToUtcMs(y, m, d, Math.floor(mins / 60), mins % 60, event.timeZone);
        const slotEndMs = slotStartMs + stepMs;

        if (slotStartMs < startMs || slotStartMs > endMs) continue;
        if (slotStartMs <= nowMs) continue;

        const overlaps = [...bookings.values()].some((b) => {
          if (b.username !== event.username || b.status.toLowerCase().startsWith("cancel")) return false;
          const bStart = Date.parse(b.start);
          const bEnd = Date.parse(b.end);
          return slotStartMs < bEnd && slotEndMs > bStart;
        });
        if (overlaps) continue;

        const dayKey = dayKeyInTimeZone(slotStartMs, viewerTz);
        slotsByDay[dayKey] ??= [];
        slotsByDay[dayKey].push({ time: new Date(slotStartMs).toISOString().replace(".000Z", "Z") });
      }
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    for (const day of Object.keys(slotsByDay)) {
      slotsByDay[day].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    }
    return slotsByDay;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const prefix = "/v1/calendar";
    if (!path.startsWith(prefix)) {
      return sendJson(res, 404, { status: "error", error: { message: "Not found" } });
    }
    const sub = path.slice(prefix.length);

    if (req.method === "POST" && sub === "/atoms/event-types") {
      const raw = JSON.parse(await readBody(req)) as Partial<EventTypeConfig>;
      if (!raw.slug || !raw.username) {
        return sendJson(res, 400, { status: "error", error: { message: "slug and username required" } });
      }
      const cfg: EventTypeConfig = {
        id: nextEventId++,
        slug: raw.slug,
        username: raw.username,
        title: raw.title ?? "Intro Call",
        description: raw.description ?? "15 min chat",
        length: raw.length ?? 30,
        timeZone: raw.timeZone ?? "America/New_York",
        startHour: raw.startHour ?? 9,
        endHour: raw.endHour ?? 17,
        location: raw.location ?? "https://meet.hanzo.ai/hanzo-intro",
        price: raw.price ?? 0,
        currency: raw.currency ?? "usd",
      };
      eventTypes.set(keyFor(cfg.username, cfg.slug), cfg);
      return sendJson(res, 201, { status: "success", data: cfg });
    }

    const publicMatch = sub.match(/^\/atoms\/event-types\/([^/]+)\/public$/);
    if (req.method === "GET" && publicMatch) {
      const slug = decodeURIComponent(publicMatch[1]);
      const username = url.searchParams.get("username") ?? "";
      const event = eventTypes.get(keyFor(username, slug));
      if (!event) {
        return sendJson(res, 404, { status: "error", error: { message: "Event type not found" } });
      }
      return sendJson(res, 200, {
        status: "success",
        data: {
          id: event.id,
          slug: event.slug,
          title: event.title,
          description: event.description,
          length: event.length,
          locations: [{ type: "integrations:daily" }],
          price: event.price,
          currency: event.currency,
          profile: { name: event.username, username: event.username },
        },
      });
    }

    if (req.method === "GET" && sub === "/slots/available") {
      const slug = url.searchParams.get("eventTypeSlug") ?? "";
      const username = url.searchParams.get("usernameList") ?? "";
      const startTime = url.searchParams.get("startTime") ?? "";
      const endTime = url.searchParams.get("endTime") ?? "";
      const timeZone = url.searchParams.get("timeZone") ?? "UTC";
      const nowOverride = url.searchParams.get("asOf");
      const nowMs = nowOverride ? Date.parse(nowOverride) : Date.now();
      const event = eventTypes.get(keyFor(username, slug));
      if (!event) {
        return sendJson(res, 404, { status: "error", error: { message: "Event type not found" } });
      }
      const slots = computeAvailableSlots(event, startTime, endTime, timeZone, nowMs);
      return sendJson(res, 200, { status: "success", data: { slots } });
    }

    if (req.method === "POST" && sub === "/bookings") {
      const body = JSON.parse(await readBody(req)) as {
        eventTypeSlug?: string;
        user?: string;
        start?: string;
        timeZone?: string;
        responses?: { name?: string; email?: string; notes?: string };
      };
      const event = eventTypes.get(keyFor(body.user ?? "", body.eventTypeSlug ?? ""));
      if (!event || !body.start || !body.responses?.name || !body.responses?.email) {
        return sendJson(res, 400, { status: "error", error: { message: "Invalid booking request" } });
      }
      const startMs = Date.parse(body.start);
      if (Number.isNaN(startMs)) {
        return sendJson(res, 400, { status: "error", error: { message: "Invalid start timestamp" } });
      }
      const endMs = startMs + event.length * 60_000;
      const conflict = [...bookings.values()].some((b) => {
        if (b.username !== event.username || b.status.toLowerCase().startsWith("cancel")) return false;
        return startMs < Date.parse(b.end) && endMs > Date.parse(b.start);
      });
      if (conflict) {
        return sendJson(res, 409, { status: "error", error: { message: "Slot already booked" } });
      }
      const uid = `bk_${pad2(nextBookingSeq++)}_${Math.random().toString(36).slice(2, 8)}`;
      const booking: StoredBooking = {
        uid,
        eventTypeSlug: event.slug,
        username: event.username,
        status: "accepted",
        start: new Date(startMs).toISOString().replace(".000Z", "Z"),
        end: new Date(endMs).toISOString().replace(".000Z", "Z"),
        title: event.title,
        location: event.location,
        attendees: [
          {
            name: body.responses.name,
            email: body.responses.email,
            timeZone: body.timeZone ?? "UTC",
          },
        ],
      };
      bookings.set(uid, booking);
      return sendJson(res, 201, { status: "success", data: booking });
    }

    const cancelMatch = sub.match(/^\/bookings\/([^/]+)\/cancel$/);
    if (req.method === "POST" && cancelMatch) {
      const uid = decodeURIComponent(cancelMatch[1]);
      const booking = bookings.get(uid);
      if (!booking) {
        return sendJson(res, 404, { status: "error", error: { message: "Booking not found" } });
      }
      booking.status = "cancelled";
      return sendJson(res, 200, { status: "success", data: booking });
    }

    const getMatch = sub.match(/^\/bookings\/([^/]+)$/);
    if (req.method === "GET" && getMatch) {
      const uid = decodeURIComponent(getMatch[1]);
      const booking = bookings.get(uid);
      if (!booking) {
        return sendJson(res, 404, { status: "error", error: { message: "Booking not found" } });
      }
      return sendJson(res, 200, { status: "success", data: booking });
    }

    return sendJson(res, 404, { status: "error", error: { message: "Route not found" } });
  });

  return {
    server,
    bookings,
    eventTypes,
    seed: (uid: string, booking: StoredBooking) => bookings.set(uid, booking),
    clearBookings: () => bookings.clear(),
  };
}

let apiBase = "";
let ref: ReturnType<typeof createCalendarReferenceServer>;
const originalFetch = globalThis.fetch;
let GuiProviderComp: (typeof import("@hanzo/gui"))["GuiProvider"];
let loadedConfig: (typeof import("@hanzo/ui/gui-config"))["config"];
let AppComp: (typeof import("../App"))["App"];

function loopbackFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const targetUrl =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (!targetUrl.startsWith(apiBase)) {
    return Promise.resolve(
      new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    );
  }
  const signal = init?.signal;
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
  }
  return new Promise<Response>((resolveFetch, rejectFetch) => {
    const reqHeaders: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      reqHeaders[key] = value;
    });

    const req = http.request(targetUrl, { method: init?.method ?? "GET", headers: reqHeaders }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        signal?.removeEventListener("abort", onAbort);
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") resHeaders.append(k, v);
          else if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item);
          }
        }
        resolveFetch(
          new Response(Buffer.concat(chunks), {
            status: res.statusCode ?? 200,
            headers: resHeaders,
          }),
        );
      });
    });

    const onAbort = () => {
      req.destroy();
      rejectFetch(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      rejectFetch(err);
    });

    if (typeof init?.body === "string") {
      req.write(init.body);
    }
    req.end();
  });
}

beforeAll(async () => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (typeof window.matchMedia !== "function") {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
  if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }

  // Silence outbound telemetry during unit tests while keeping loopback /v1/calendar real.
  Object.defineProperty(navigator, "globalPrivacyControl", {
    configurable: true,
    value: true,
  });

  ref = createCalendarReferenceServer();
  await new Promise<void>((resolveListen) => ref.server.listen(0, "127.0.0.1", resolveListen));
  const addr = ref.server.address() as AddressInfo;
  apiBase = `http://127.0.0.1:${addr.port}/v1/calendar`;

  // Bridge fetch to Node http.request to avoid jsdom vs Node undici AbortSignal realm mismatch.
  globalThis.fetch = loopbackFetch as typeof fetch;

  // Bind api.ts (import.meta.env.VITE_CAL_API) cleanly to the ephemeral loopback server.
  vi.stubEnv("VITE_CAL_API", apiBase);
  vi.resetModules();

  const [guiMod, configMod, apiMod, appMod] = await Promise.all([
    import("@hanzo/gui"),
    import("@hanzo/ui/gui-config"),
    import("../api"),
    import("../App"),
  ]);
  expect(apiMod.calendarApi).toBe(apiBase);
  GuiProviderComp = guiMod.GuiProvider;
  loadedConfig = configMod.config;
  AppComp = appMod.App;
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
  ref.server.closeAllConnections?.();
  await new Promise<void>((resolveClose) => ref.server.close(() => resolveClose()));
});

describe("publishable key invariants", () => {
  it("mints and resolves host/eventSlug pairs and rejects traversal", () => {
    expect(mint({ host: "hanzo", eventSlug: "intro" })).toBe("pk_aGFuem8vaW50cm8");
    expect(resolve("pk_aGFuem8vaW50cm8")).toEqual({ host: "hanzo", eventSlug: "intro" });
    expect(resolve("pk-secret-key")).toBeNull();
    expect(resolve("pk_" + btoa("../etc/passwd"))).toBeNull();
    expect(resolve("pk_" + btoa("hanzo/.."))).toBeNull();
    expect(resolve("pk_not-valid%%%")).toBeNull();
  });
});

describe("local /v1/calendar backend contract", () => {
  it("creates event types and converts slots cleanly across IANA timezones and DST", async () => {
    const createRes = await loopbackFetch(`${apiBase}/atoms/event-types`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "hanzo",
        slug: "intro",
        title: "Intro with Hanzo",
        length: 30,
        timeZone: "America/New_York",
        startHour: 17,
        endHour: 18,
      }),
    });
    expect(createRes.status).toBe(201);

    const pubRes = await loopbackFetch(`${apiBase}/atoms/event-types/intro/public?username=hanzo`);
    expect(pubRes.status).toBe(200);
    const pubBody = (await pubRes.json()) as { status: string; data: { slug: string; length: number } };
    expect(pubBody.status).toBe("success");
    expect(pubBody.data.slug).toBe("intro");
    expect(pubBody.data.length).toBe(30);

    // Winter (EST = UTC-5): 17:00 America/New_York == 22:00Z
    const winterQ = new URLSearchParams({
      eventTypeSlug: "intro",
      usernameList: "hanzo",
      startTime: "2027-01-13T00:00:00Z",
      endTime: "2027-01-14T23:59:59Z",
      timeZone: "America/New_York",
      asOf: "2027-01-01T00:00:00Z",
    });
    const winterRes = await (await loopbackFetch(`${apiBase}/slots/available?${winterQ}`)).json();
    expect(winterRes.data.slots["2027-01-13"].map((s: { time: string }) => s.time)).toEqual([
      "2027-01-13T22:00:00Z",
      "2027-01-13T22:30:00Z",
    ]);

    // Summer (EDT = UTC-4): 17:00 America/New_York == 21:00Z -> 04:00 next day in Asia/Ho_Chi_Minh (UTC+7)
    const summerNyQ = new URLSearchParams({
      eventTypeSlug: "intro",
      usernameList: "hanzo",
      startTime: "2027-07-14T00:00:00Z",
      endTime: "2027-07-14T23:59:59Z",
      timeZone: "America/New_York",
      asOf: "2027-07-01T00:00:00Z",
    });
    const summerNy = await (await loopbackFetch(`${apiBase}/slots/available?${summerNyQ}`)).json();
    expect(summerNy.data.slots["2027-07-14"].map((s: { time: string }) => s.time)).toEqual([
      "2027-07-14T21:00:00Z",
      "2027-07-14T21:30:00Z",
    ]);

    const summerVnQ = new URLSearchParams({
      eventTypeSlug: "intro",
      usernameList: "hanzo",
      startTime: "2027-07-14T00:00:00Z",
      endTime: "2027-07-14T23:59:59Z",
      timeZone: "Asia/Ho_Chi_Minh",
      asOf: "2027-07-01T00:00:00Z",
    });
    const summerVn = await (await loopbackFetch(`${apiBase}/slots/available?${summerVnQ}`)).json();
    expect(summerVn.data.slots["2027-07-15"].map((s: { time: string }) => s.time)).toEqual([
      "2027-07-14T21:00:00Z",
      "2027-07-14T21:30:00Z",
    ]);
  });

  it("prevents sequential and concurrent double-booking and releases slots on cancel", async () => {
    await loopbackFetch(`${apiBase}/atoms/event-types`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "race-host",
        slug: "sync",
        title: "Race Check",
        length: 30,
        timeZone: "UTC",
        startHour: 10,
        endHour: 12,
      }),
    });

    const targetSlot = "2027-08-10T10:00:00Z";
    const payload = (email: string) =>
      JSON.stringify({
        eventTypeSlug: "sync",
        user: "race-host",
        start: targetSlot,
        timeZone: "Europe/London",
        responses: { name: "Test User", email },
      });

    // Two simultaneous requests for the exact same slot: one wins (201), one conflicts (409).
    const [r1, r2] = await Promise.all([
      loopbackFetch(`${apiBase}/bookings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload("one@example.com"),
      }),
      loopbackFetch(`${apiBase}/bookings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload("two@example.com"),
      }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const winnerBody = await (r1.status === 201 ? r1 : r2).json();
    const uid = winnerBody.data.uid as string;

    // Booked slot must be excluded from availability.
    const q = new URLSearchParams({
      eventTypeSlug: "sync",
      usernameList: "race-host",
      startTime: "2027-08-10T00:00:00Z",
      endTime: "2027-08-10T23:59:59Z",
      timeZone: "UTC",
      asOf: "2027-08-01T00:00:00Z",
    });
    const availDuring = await (await loopbackFetch(`${apiBase}/slots/available?${q}`)).json();
    const timesDuring = availDuring.data.slots["2027-08-10"].map((s: { time: string }) => s.time);
    expect(timesDuring).not.toContain(targetSlot);

    // Cancel releases the slot immediately.
    const cancelRes = await loopbackFetch(`${apiBase}/bookings/${uid}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "Reschedule" }),
    });
    expect(cancelRes.status).toBe(200);

    const availAfter = await (await loopbackFetch(`${apiBase}/slots/available?${q}`)).json();
    const timesAfter = availAfter.data.slots["2027-08-10"].map((s: { time: string }) => s.time);
    expect(timesAfter).toContain(targetSlot);
  });
});

describe("React booking -> confirmation -> cancellation E2E flow", () => {
  it("completes booking with prefill PII scrubbing, confirmation, and two-click cancellation", async () => {
    ref.clearBookings();
    await loopbackFetch(`${apiBase}/atoms/event-types`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "hanzo",
        slug: "intro",
        title: "Intro Call",
        description: "Architecture walkthrough",
        length: 30,
        timeZone: "UTC",
        startHour: 0,
        endHour: 24,
        location: "https://meet.hanzo.ai/hanzo-room",
      }),
    });

    window.history.pushState(
      {},
      "",
      "/hanzo/intro?name=Grace%20Hopper&email=grace%40example.com&notes=Compiler%20sync&ref=sales",
    );

    render(
      <GuiProviderComp config={loadedConfig} defaultTheme="light" disableInjectCSS>
        <AppComp />
      </GuiProviderComp>,
    );

    // URL PII params must be scrubbed immediately while keeping unrelated params (?ref=sales).
    await waitFor(() => {
      expect(window.location.pathname).toBe("/hanzo/intro");
      expect(window.location.search).toBe("?ref=sales");
    });

    // Wait for available days in the current month, advancing once only if the month has none left.
    let dayButtons = screen.queryAllByRole("button", { name: /times available$/i });
    if (dayButtons.length === 0) {
      try {
        dayButtons = await screen.findAllByRole(
          "button",
          { name: /times available$/i },
          { timeout: 5000 },
        );
      } catch {
        fireEvent.click(await screen.findByRole("button", { name: "Next month" }));
        dayButtons = await screen.findAllByRole(
          "button",
          { name: /times available$/i },
          { timeout: 5000 },
        );
      }
    }
    const dayBtn = dayButtons[dayButtons.length - 1];

    fireEvent.click(dayBtn);

    const slotBtn = await screen.findAllByRole("button", { name: /^Book /i });
    fireEvent.click(slotBtn[0]);

    // Verify prefill populated the details form before confirming.
    const confirmBtn = await screen.findByRole("button", { name: /Confirm booking/i });
    expect((screen.getByDisplayValue("Grace Hopper") as HTMLInputElement).value).toBe("Grace Hopper");
    expect((screen.getByDisplayValue("grace@example.com") as HTMLInputElement).value).toBe("grace@example.com");

    fireEvent.click(confirmBtn);

    // Navigated to /booking/:uid -> Confirmation reveals capability-protected location.
    await waitFor(() => {
      expect(window.location.pathname).toMatch(/^\/booking\/bk_/);
    });
    expect(await screen.findByText("Confirmed")).toBeTruthy();
    expect(screen.getByText("https://meet.hanzo.ai/hanzo-room")).toBeTruthy();
    expect(screen.getByText(/Grace Hopper · grace@example\.com/)).toBeTruthy();

    // Two-step anti-clickjacking cancel: first click prompts, "Keep it" aborts, second confirms.
    const cancelTrigger = screen.getByRole("button", { name: "Cancel booking" });
    fireEvent.click(cancelTrigger);
    expect(screen.getByText(/Cancel this booking\?/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(screen.queryByText(/Cancel this booking\?/)).toBeNull();
    expect(screen.getByText("Confirmed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel booking" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, cancel it" }));

    expect(await screen.findByText("Canceled")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel booking" })).toBeNull();
  });

  it("handles canceled spelling, invalid dates, and non-2xx API responses in Confirmation", async () => {
    // 1) "canceled" (American spelling) + unparseable start timestamp must not show "Invalid Date".
    ref.seed("bk_canceled_spell", {
      uid: "bk_canceled_spell",
      eventTypeSlug: "intro",
      username: "hanzo",
      status: "canceled",
      start: "not-a-date",
      end: "not-a-date",
      title: "Already Canceled Call",
      location: "",
      attendees: [],
    });

    window.history.pushState({}, "", "/booking/bk_canceled_spell");
    render(
      <GuiProviderComp config={loadedConfig} defaultTheme="light" disableInjectCSS>
        <AppComp />
      </GuiProviderComp>,
    );

    expect(await screen.findByText("Canceled")).toBeTruthy();
    expect(screen.getByText("Already Canceled Call")).toBeTruthy();
    expect(screen.queryByText(/Invalid Date/i)).toBeNull();
    cleanup();

    // 2) Non-2xx response must surface server error rather than crashing or hanging on "Loading...".
    window.history.pushState({}, "", "/booking/missing-booking-uid");
    render(
      <GuiProviderComp config={loadedConfig} defaultTheme="light" disableInjectCSS>
        <AppComp />
      </GuiProviderComp>,
    );
    expect(await screen.findByText("Booking not found")).toBeTruthy();
  });
});
