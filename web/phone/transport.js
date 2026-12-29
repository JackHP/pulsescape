// WebSocket link to the PC server. Reconnects by itself.
//
// Frames produced while the link is down are counted, not queued: a backlog
// would arrive late and all at once, which is no use for a live display. The
// gap shows up in the frame counters, so it's visible in the data.

const MAX_BUFFERED_BYTES = 1_000_000; // ~170 frames; beyond this Wi-Fi is stalling
const PING_INTERVAL_MS = 2000;

// Clock sync, so the PC can measure network delay: every 2 s we send our
// clock time (t0); the PC replies with its clock time (t1); when the reply
// arrives (t2) the round trip is t2 - t0. Assuming the trip each way takes
// half of that, the PC's clock read t1 at our time (t0 + t2) / 2, so
// offset = t1 - (t0 + t2) / 2 converts our times to the PC's clock.

export class PhoneLink {
  constructor(url, { onState, onControl, onClock, hello }) {
    this.url = url;
    this.onState = onState;
    this.onControl = onControl;
    this.onClock = onClock;
    this.hello = hello; // function returning the hello message, sent on every (re)connect
    this.sticky = new Map(); // control messages re-sent after hello on every (re)connect
    this.sent = 0;
    this.dropped = 0;
    this.ws = null;
    this.retryMs = 500;
    this.closed = false; // true after close(): no more reconnecting
  }

  get isOpen() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Send a JSON control message now if connected (returns false if not). */
  sendControl(message) {
    if (!this.isOpen) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  /** A control message every server session should have (e.g. the camera report). */
  setSticky(key, message) {
    this.sticky.set(key, message);
    this.sendControl(message);
  }

  connect() {
    this.onState("connecting");
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      this.retryMs = 500;
      ws.send(JSON.stringify(this.hello()));
      for (const message of this.sticky.values()) ws.send(JSON.stringify(message));
      this.onState("open");
      this.pingTimer = setInterval(() => this.sendControl({ type: "ping", t0: performance.now() }), PING_INTERVAL_MS);
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      const msg = JSON.parse(ev.data);
      if (msg.type === "pong") {
        const t2 = performance.now();
        const rtt = t2 - msg.t0;
        const offset = msg.t1 - (msg.t0 + t2) / 2;
        this.sendControl({ type: "clock", rtt_ms: rtt, offset_ms: offset, t_ms: (msg.t0 + t2) / 2 });
        this.onClock?.(rtt);
      } else {
        this.onControl?.(msg);
      }
    };
    ws.onclose = () => {
      clearInterval(this.pingTimer);
      if (this.closed) return;
      this.onState("reconnecting");
      this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 5000);
    };
    this.ws = ws;
  }

  /** Hang up for good (the page could not start after all): no reconnecting, no more pings. */
  close() {
    this.closed = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.retryTimer);
    this.ws?.close();
    this.ws = null;
  }

  /** Send one encoded frame. Returns false (and counts it) if it couldn't go. */
  sendFrame(buffer) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.dropped++;
      return false;
    }
    ws.send(buffer);
    this.sent++;
    return true;
  }
}
