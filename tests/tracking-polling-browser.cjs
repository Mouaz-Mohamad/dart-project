// Native BroadcastChannel/Web Locks regression; synthetic API, no real accounts.
"use strict";
const assert = require("node:assert/strict"), http = require("node:http"), fs = require("node:fs");
const { chromium } = require("playwright");
let liveReads = 0, commerceReads = 0;
const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/")) {
    if (req.url.endsWith("tracking/live")) liveReads++; else commerceReads++;
    res.setHeader("Content-Type", "application/json"); return res.end('{"orders":[],"returns":[]}');
  }
  const scripts = { "/tracking.js": "Js/dart-tracking.js", "/client.js": "src/storefront/platform/api-client.js" };
  if (scripts[req.url]) { res.setHeader("Content-Type", "text/javascript"); return res.end(fs.readFileSync(scripts[req.url])); }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><title>Tracking read fixture</title><script>
    const API_BASE=location.origin;let apiUserCache={id:'one',customerId:'customer'};
    window.DartPlatform={currentUser:()=>apiUserCache,hydrateCustomerCommerce:()=>Promise.resolve()};
    window.DartState={read:()=>[],formatMoney:String};
    </script><script src="/client.js"></script><script>
    window.DartApi={baseUrl:API_BASE,request:apiRequest};
    </script><script src="/tracking.js"></script>`);
});
(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE || chromium.executablePath(),
    args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const context = await browser.newContext(), a = await context.newPage(), b = await context.newPage();
    const origin = `http://127.0.0.1:${server.address().port}`, errors = [];
    for (const page of [a, b]) page.on("pageerror", error => errors.push(error.message));
    await Promise.all([a.goto(origin), b.goto(origin)]);
    const read = page => page.evaluate(() => DartApi.request("/api/v1/me/tracking/live", { pollRevision: "native", pollMaxAgeMs: 4500 }));
    await Promise.all([read(a), read(b)]);
    assert.equal(liveReads, 1, "native Web Locks serialize tab requests and BroadcastChannel shares the response");
    await read(b); assert.equal(liveReads, 1);
    // A tab opened after the first response must still receive the cached
    // projection from an already-open tab through BroadcastChannel.
    const late = await context.newPage();
    late.on("pageerror", error => errors.push(error.message));
    await late.goto(origin);
    await read(late); assert.equal(liveReads, 1, "late tabs reuse a live response while another authorized tab remains open");
    await late.close();
    await b.evaluate(() => { apiUserCache = { id: "two", customerId: "other" }; dispatchEvent(new Event("dart:customer-session-changed")); });
    await read(b); assert.equal(liveReads, 2, "another signed-in account never consumes the first account's projection");
    await a.evaluate(() => DartApi.request("/api/v1/me/commerce"));
    await a.evaluate(() => DartApi.request("/api/v1/me/commerce"));
    assert.equal(commerceReads, 2, "interactive account reads bypass the polling cache");
    assert.equal(await a.evaluate(() => localStorage.length), 0);
    assert.deepEqual(errors, []);
    console.log("PASS native Chromium tracking: cross-tab request coalescing, account isolation, uncached interactive reads and no persistent business storage");
  } finally {
    await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); server.closeAllConnections(); server.close(); process.exitCode = 1; });
