import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";

import { calendarApi } from "../api";
import { Page } from "../Page";

type Booking = {
  uid: string;
  title: string;
  status: string;
  startTime?: string;
  start?: string;
  location?: string;
  attendees?: { name?: string; email?: string }[];
};

// The booking confirmation / manage view for /booking/:uid. The uid is the booking's
// opaque capability, so Base reveals the real meeting location here (never before
// booking). Offers cancellation.
//
// Cancelling takes two clicks, and the second one is not where the first was.
// Holding the uid is the whole of the authority to cancel, and this page is
// framable — the server allows framing so a host page can embed /embed, and the
// allowance is per-server, not per-path. So any page that learns a uid can put
// this one under an invisible frame and collect a click. One click was enough to
// destroy a meeting; two, in different places, is not something a visitor lands
// on by being aimed at it.
export function Confirmation() {
  const { uid = "" } = useParams();
  const [booking, setBooking] = useState<Booking | null>(null);
  const [error, setError] = useState("");
  const [canceling, setCanceling] = useState(false);
  const [confirming, setConfirming] = useState(false);

  // A booking lands here by navigation from the Booker, which leaves the
  // keyboard on nothing; the title takes focus, so the next Tab is this page's
  // and a screen reader announces where it is.
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (booking) title.current?.focus();
  }, [booking?.uid]);

  useEffect(() => {
    fetch(`${calendarApi}/bookings/${encodeURIComponent(uid)}`)
      .then(async (r) => {
        const res = await r.json().catch(() => null);
        if (r.ok && res?.status === "success" && res.data) {
          setBooking(res.data);
        } else {
          setError(res?.error?.message ?? "Booking not found");
        }
      })
      .catch(() => setError("Booking not found"));
  }, [uid]);

  const cancel = () => {
    setCanceling(true);
    fetch(`${calendarApi}/bookings/${encodeURIComponent(uid)}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "" }),
    })
      .then(async (r) => {
        const res = await r.json().catch(() => null);
        if (r.ok && res?.status === "success" && res.data) {
          setBooking(res.data);
        } else {
          setError(res?.error?.message ?? "Could not cancel");
        }
      })
      .catch(() => setError("Could not cancel"))
      .finally(() => setCanceling(false));
  };

  if (error) {
    return (
      <Page>
        <div className="card">
          <p className="muted">{error}</p>
        </div>
      </Page>
    );
  }
  if (!booking) {
    return (
      <Page>
        <div className="card">
          <p className="muted">Loading…</p>
        </div>
      </Page>
    );
  }

  const normalizedStatus = (booking.status ?? "").toLowerCase();
  const canceled = normalizedStatus === "cancelled" || normalizedStatus === "canceled";
  const rawWhen = booking.startTime ?? booking.start ?? "";
  const parsedWhen = rawWhen ? new Date(rawWhen) : null;
  const formattedWhen =
    parsedWhen && !Number.isNaN(parsedWhen.getTime())
      ? parsedWhen.toLocaleString(undefined, {
          weekday: "long",
          month: "long",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : null;
  const attendee = booking.attendees?.[0];

  return (
    <Page>
      <div className="card">
        <div className={`badge ${canceled ? "badge-off" : "badge-on"}`}>
          {canceled ? "Canceled" : "Confirmed"}
        </div>
        <h1 ref={title} tabIndex={-1}>
          {booking.title}
        </h1>
        {formattedWhen ? <p className="when">{formattedWhen}</p> : null}
        {booking.location ? <p className="loc">{booking.location}</p> : null}
        {attendee ? (
          <p className="muted">
            {attendee.name}
            {attendee.email ? ` · ${attendee.email}` : ""}
          </p>
        ) : null}
        {canceled ? null : confirming ? (
          <div className="confirm">
            <p className="muted">Cancel this booking? The time is released and the host is told.</p>
            {/* Keeping it comes first, and takes the place the first click was in:
                the same click twice — the one bait a hidden frame can set up
                without seeing this page — keeps the booking. */}
            <button className="keep" onClick={() => setConfirming(false)} disabled={canceling}>
              Keep it
            </button>
            <button className="cancel" onClick={cancel} disabled={canceling}>
              {canceling ? "Canceling…" : "Yes, cancel it"}
            </button>
          </div>
        ) : (
          <button className="cancel" onClick={() => setConfirming(true)}>
            Cancel booking
          </button>
        )}
      </div>
    </Page>
  );
}
