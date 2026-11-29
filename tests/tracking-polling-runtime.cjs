"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), vm = require("node:vm");
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture(status = "Representative On The Way") {
  let time = 1800000000000, timerId = 0, snapshots = 0, lives = 0, failure;
  let orders = [{ id: "order", orderId: "K-1", clientId: "customer", status }];
  const timers = new Map(), listeners = new Map(), documentListeners = new Map();
  const window = { navigator: { onLine: true }, addEventListener: (name, fn) => listeners.set(name, fn),
    DartState: { read: key => key === "dart_orders" ? orders : [], formatMoney: String },
    DartPlatform: { currentUser: () => ({ id: "user", customerId: "customer" }), hydrateCustomerCommerce: async () => { snapshots++; } },
    DartApi: { request: async () => { lives++; if (failure) throw failure; return { orders, returns: [] }; } } };
  const document = { hidden: false, getElementById: () => null, addEventListener: (name, fn) => documentListeners.set(name, fn) };
  class Clock extends Date { static now() { return time; } }
  vm.runInNewContext(fs.readFileSync("Js/dart-tracking.js", "utf8"), {
    window, document, location: { search: "" }, sessionStorage: { getItem() { return null; } },
    URLSearchParams, Date: Clock, console: { warn() {} },
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, at: time + ms }); return id; }, clearTimeout: id => timers.delete(id),
  });
  return { window, document, listeners, documentListeners, timers,
    get counts() { return { snapshots, lives }; }, set failure(error) { failure = error; },
    setStatus(value) { orders = [{ ...orders[0], status: value }]; },
    async start() { documentListeners.get("DOMContentLoaded")(); await tick(); },
    async advance(ms) {
      const target = time + ms;
      for (let i = 0; i < 100; i++) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > target) break;
        time = next[1].at; timers.delete(next[0]); next[1].fn(); await tick();
      }
      time = target; await tick();
    } };
}

(async () => {
  const f = fixture(); await f.start(); assert.deepEqual(f.counts, { snapshots: 1, lives: 1 });
  await f.advance(59999); assert.deepEqual(f.counts, { snapshots: 1, lives: 12 });
  await f.advance(1); assert.deepEqual(f.counts, { snapshots: 2, lives: 13 });
  f.document.hidden = true; f.documentListeners.get("visibilitychange")();
  assert.equal(f.timers.size, 0); await f.advance(120000); assert.equal(f.counts.lives, 13);
  f.document.hidden = false; f.documentListeners.get("visibilitychange")(); await tick(); assert.equal(f.counts.snapshots, 3);
  f.window.navigator.onLine = false; f.listeners.get("offline")(); await f.advance(60000); assert.equal(f.counts.lives, 14);
  f.window.navigator.onLine = true; f.listeners.get("online")(); await tick(); assert.equal(f.counts.lives, 15);
  f.setStatus("Delivered"); await f.advance(5000); assert.equal(f.timers.size, 0, "terminal snapshot stops polling");

  const idle = fixture("Preparing"); await idle.start(); await idle.advance(29999); assert.equal(idle.counts.lives, 1);
  await idle.advance(1); assert.equal(idle.counts.lives, 2);
  const quietDelivery = fixture(); quietDelivery.window.DartBackgroundPolicy = { allows: () => false };
  await quietDelivery.start(); await quietDelivery.advance(5000);
  assert.equal(quietDelivery.counts.lives, 2, "quiet hours never disable an actual delivery");
  const quietWaiting = fixture("Preparing"); quietWaiting.window.DartBackgroundPolicy = { allows: () => false };
  await quietWaiting.start(); await quietWaiting.advance(60000);
  assert.deepEqual(quietWaiting.counts, { snapshots: 1, lives: 0 }, "quiet waiting tabs check only the local clock after initial hydration");
  const limited = fixture(); limited.failure = { status: 429, retryAfterMs: 90000 }; await limited.start();
  await limited.advance(89999); assert.equal(limited.counts.lives, 1, "Retry-After pauses both periodic reads");
  limited.failure = null; await limited.advance(1); assert.equal(limited.counts.lives, 2);
  const unauthorized = fixture(); unauthorized.failure = { status: 401 }; await unauthorized.start();
  assert.equal(unauthorized.timers.size, 0); await unauthorized.advance(300000); assert.equal(unauthorized.counts.lives, 1);

  // Two independent tab runtimes share authorized GET results, never writes or
  // another account's responses. No durable browser storage is involved.
  const channels = new Map(), queues = new Map(); let requests = 0;
  class Channel {
    constructor(name) { this.name = name; if (!channels.has(name)) channels.set(name, new Set()); channels.get(name).add(this); }
    postMessage(data) { for (const peer of channels.get(this.name)) if (peer !== this) queueMicrotask(() => peer.onmessage?.({ data: structuredClone(data) })); }
    close() { channels.get(this.name).delete(this); }
  }
  const locks = { request(name, fn) { const next = (queues.get(name) || Promise.resolve()).then(fn); queues.set(name, next.catch(() => {})); return next; } };
  function tab(user = "one") {
    const events = new Map(), window = { navigator: { locks }, BroadcastChannel: Channel, addEventListener: (name, fn) => events.set(name, fn) };
    const context = vm.createContext({ window, API_BASE: "https://api.test", apiUserCache: { id: user }, document: { cookie: "" }, location: { origin: "https://api.test" },
      fetch: async () => { requests++; return { ok: true, json: async () => ({ orders: [user] }) }; },
      setTimeout, clearTimeout, console });
    const trackingSource = fs.readFileSync("Js/dart-tracking.js", "utf8");
    vm.runInContext('window.DartPlatform = { currentUser: () => apiUserCache };' +
      trackingSource.slice(trackingSource.indexOf('  const trackingReads'), trackingSource.indexOf('  function canRefresh()')) +
      'window.DartTracking = { shareRead }; window.addEventListener("dart:customer-session-changed", resetTrackingReads);', context);
    vm.runInContext(fs.readFileSync("src/storefront/platform/api-client.js", "utf8") + "\nglobalThis.readApi = apiRequest;", context);
    return { context, events, read: context.readApi };
  }
  const a = tab(), b = tab(), options = { pollRevision: "live", pollMaxAgeMs: 4500 };
  const results = await Promise.all([a.read("/api/v1/me/tracking/live", options), b.read("/api/v1/me/tracking/live", options)]);
  assert.equal(requests, 1, "parallel tabs serialize and reuse the live read"); assert.deepEqual(results[0], results[1]);
  const c = tab("two"); await c.read("/api/v1/me/tracking/live", options); assert.equal(requests, 2);
  await a.read("/api/v1/me/tracking/live", { method: "POST", ...options }); assert.equal(requests, 3, "writes bypass sharing");
  vm.runInContext("apiUserCache = null", a.context); a.events.get("dart:customer-session-changed")();
  await a.read("/api/v1/me/tracking/live", options); assert.equal(requests, 4, "logout clears private read cache");
  // Exercise real road refresh decisions without a provider or a map renderer.
  let routeTime = 1800000000000, routeReads = 0, routeFailure = false;
  class RouteClock extends Date { static now() { return routeTime; } }
  const road = [[30, 31], [30.01, 31.01]], routeContext = vm.createContext({
    window: { DartApi: { request: async url => {
      assert.match(url, /me\/tracking\/orders\/K-1\/route/); routeReads++;
      if (routeFailure) throw Error("offline"); return { geometry: road };
    } } }, Date: RouteClock, ROAD_ROUTE_REFRESH_MS: 15000, canRefresh: () => true,
  });
  const trackingSource = fs.readFileSync("Js/dart-tracking.js", "utf8");
  vm.runInContext(trackingSource.slice(trackingSource.indexOf("  function distanceToTrackingRoad"), trackingSource.indexOf("  function animateCourier")) +
    "globalThis.refreshRoad = refreshRoadRoute;", routeContext);
  let painted;
  const state = { kind: "order", record: { orderId: "K-1" }, roadRouteRequestId: 0,
    route: { setLatLngs: value => { painted = value; }, getLatLngs: () => painted || [] } };
  await routeContext.refreshRoad(state, { lat: 30, lng: 31 }, true);
  routeTime += 90000; await routeContext.refreshRoad(state, { lat: 30.005, lng: 31.005 });
  assert.equal(routeReads, 1, "moving along an existing road does not request another route");
  await routeContext.refreshRoad(state, { lat: 30.02, lng: 31 }); assert.equal(routeReads, 2);
  routeFailure = true; routeTime += 15001;
  await routeContext.refreshRoad(state, { lat: 30.02, lng: 31 }); assert.equal(painted, road, "failure preserves the last valid road");

  console.log("PASS adaptive tracking: live/idle cadence, snapshots, terminal stop, visibility, offline, 429, 401 and cross-tab account isolation");
})().catch(error => { console.error(error); process.exitCode = 1; });
