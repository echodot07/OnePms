import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

describe("browser and request security", async () => {
  const { app, owner } = await testHotel();

  it("sets restrictive browser security headers", async () => {
    const r = await app.inject({ method: "GET", url: "/api/health" });
    assert.match(String(r.headers["content-security-policy"]), /frame-ancestors 'none'/);
    assert.equal(r.headers["x-content-type-options"], "nosniff");
    assert.equal(r.headers["referrer-policy"], "no-referrer");
    assert.equal(r.headers["x-frame-options"], "DENY");
    assert.equal(r.headers["access-control-allow-origin"], undefined);
  });

  it("rejects a cross-origin authenticated write", async () => {
    const r = await app.inject({
      method: "PATCH",
      url: "/api/property",
      headers: {
        cookie: owner,
        origin: "https://evil.example",
        host: "localhost:3001",
        "content-type": "application/json",
      },
      payload: JSON.stringify({ overbookingEnabled: false }),
    });
    assert.equal(r.statusCode, 403);
  });

  it("allows a same-origin authenticated write", async () => {
    const r = await app.inject({
      method: "PATCH",
      url: "/api/property",
      headers: {
        cookie: owner,
        origin: "http://localhost:3001",
        host: "localhost:3001",
        "content-type": "application/json",
      },
      payload: JSON.stringify({ overbookingEnabled: false }),
    });
    assert.equal(r.statusCode, 200);
  });
});
