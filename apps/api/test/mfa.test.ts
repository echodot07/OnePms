import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { base32Encode, currentStep, totp, verifyTotp } from "../src/mfa.js";
import { OWNER_PW, testHotel } from "./helpers.js";

describe("TOTP math", () => {
  it("matches the RFC 6238 test vector", () => {
    const secret = base32Encode(Buffer.from("12345678901234567890"));
    assert.equal(totp(secret, 1), "287082"); // T=59s → 94287082, last 6 digits
    assert.equal(totp(secret, 37037036), "081804"); // T=1111111109
  });

  it("allows ±30s drift and refuses reuse", () => {
    const secret = base32Encode(Buffer.from("12345678901234567890"));
    const now = 1111111109 * 1000;
    const step = currentStep(now);
    assert.equal(verifyTotp(secret, totp(secret, step - 1), null, now), step - 1);
    assert.equal(verifyTotp(secret, totp(secret, step - 2), null, now), null);
    assert.equal(verifyTotp(secret, totp(secret, step), step, now), null, "same code twice");
  });
});

describe("two-factor sign-in", async () => {
  const { call, owner, pg } = await testHotel("2026-10-01");
  let secret = "";
  let recovery: string[] = [];
  const codeNow = () => totp(secret, currentStep());

  it("owner can't require 2FA for everyone before setting up their own", async () => {
    const r = await call("PATCH", "/api/property", { mfaRequired: true }, owner);
    assert.equal(r.status, 400);
  });

  it("setup needs a correct first code, then gives 10 recovery codes", async () => {
    const s = await call("POST", "/api/auth/mfa/setup", {}, owner);
    secret = s.body.secret;
    assert.match(s.body.otpauthUrl, /^otpauth:\/\/totp\//);
    assert.equal((await call("POST", "/api/auth/mfa/enable", { code: "000000" }, owner)).status, 400);
    const e = await call("POST", "/api/auth/mfa/enable", { code: codeNow() }, owner);
    assert.equal(e.status, 200, JSON.stringify(e.body));
    recovery = e.body.recoveryCodes;
    assert.equal(recovery.length, 10);
  });

  it("sign-in now asks for a code; wrong code fails, right code works", async () => {
    const login = await call("POST", "/api/auth/login", { email: "owner@example.com", password: OWNER_PW });
    assert.equal(login.body.mfaRequired, true);
    assert.equal(login.cookie, undefined, "no session before the code");
    assert.equal((await call("POST", "/api/auth/mfa/verify", { challenge: login.body.challenge, code: "123456" })).status, 401);
    // The code used during setup can't be replayed; wait-free: use a recovery code instead.
    const ok = await call("POST", "/api/auth/mfa/verify", { challenge: login.body.challenge, code: recovery[0]!.toLowerCase() });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.ok(ok.cookie);
    assert.equal(ok.body.recoveryCodesLeft, 9);
  });

  it("a recovery code works only once", async () => {
    const login = await call("POST", "/api/auth/login", { email: "owner@example.com", password: OWNER_PW });
    assert.equal((await call("POST", "/api/auth/mfa/verify", { challenge: login.body.challenge, code: recovery[0]! })).status, 401);
  });

  it("5 wrong codes kill the challenge", async () => {
    const login = await call("POST", "/api/auth/login", { email: "owner@example.com", password: OWNER_PW });
    for (let i = 0; i < 5; i++) await call("POST", "/api/auth/mfa/verify", { challenge: login.body.challenge, code: "000000" });
    const r = await call("POST", "/api/auth/mfa/verify", { challenge: login.body.challenge, code: recovery[1]! });
    assert.equal(r.status, 401);
    assert.match(r.body.error, /Start again/);
  });

  it("when required, staff without 2FA can only reach setup until they enroll", async () => {
    assert.equal((await call("PATCH", "/api/property", { mfaRequired: true }, owner)).status, 200);
    const roles = (await call("GET", "/api/roles", undefined, owner)).body;
    const fd = roles.find((r: any) => r.name === "Front Desk");
    await call("POST", "/api/users", { email: "desk@example.com", displayName: "Desk", roleId: fd.id, password: "front desk pass 1" }, owner);
    const desk = (await call("POST", "/api/auth/login", { email: "desk@example.com", password: "front desk pass 1" })).cookie!;
    const me = await call("GET", "/api/me", undefined, desk);
    assert.equal(me.body.mfaSetupRequired, true);
    assert.equal((await call("GET", "/api/room-rack", undefined, desk)).status, 403);
    assert.equal((await call("POST", "/api/auth/mfa/disable", { password: OWNER_PW }, owner)).status, 409, "can't turn off when required");
    const s = await call("POST", "/api/auth/mfa/setup", {}, desk);
    assert.equal((await call("POST", "/api/auth/mfa/enable", { code: totp(s.body.secret, currentStep()) }, desk)).status, 200);
    assert.equal((await call("GET", "/api/room-rack", undefined, desk)).status, 200);
  });

  it("owner resets a lost phone: staff member is signed out and must enroll again", async () => {
    const users = (await call("GET", "/api/users", undefined, owner)).body;
    const d = users.find((u: any) => u.email === "desk@example.com");
    assert.equal(d.mfaEnabled, true);
    assert.equal((await call("PATCH", `/api/users/${d.id}`, { resetMfa: true }, owner)).status, 200);
    const desk = (await call("POST", "/api/auth/login", { email: "desk@example.com", password: "front desk pass 1" }));
    assert.equal(desk.body.mfaRequired, undefined, "no 2FA → normal session, but setup is forced");
    assert.equal((await call("GET", "/api/me", undefined, desk.cookie)).body.mfaSetupRequired, true);
  });

  it("secrets are stored encrypted and recovery codes only as hashes", async () => {
    const row = (await pg.query(`select mfa_totp_secret_enc from users where email = 'owner@example.com'`)).rows[0];
    assert.match(row.mfa_totp_secret_enc, /^v1\./);
    assert.ok(!row.mfa_totp_secret_enc.includes(secret));
    const codes = (await pg.query(`select code_hash from mfa_recovery_codes`)).rows.map((r: any) => r.code_hash);
    assert.ok(codes.every((h: string) => /^[0-9a-f]{64}$/.test(h)));
  });
});
