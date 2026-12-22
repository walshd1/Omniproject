import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stepUpFresh, stepUpWindowMs, reauthFresh, reauthMethodFor } from "./step-up";

/**
 * Step-up freshness window: a sensitive action requires a recent re-auth stamp.
 */
afterEach(() => { delete process.env["STEP_UP_MINUTES"]; });

test("a session with no step-up is never fresh", () => {
  assert.equal(stepUpFresh(null, Date.now()), false);
  assert.equal(stepUpFresh({}, Date.now()), false);
});

test("a recent step-up is fresh; a stale one is not", () => {
  const now = 1_000_000;
  assert.equal(stepUpFresh({ stepUpAt: now - 60_000 }, now), true); // 1 min ago, within 5
  assert.equal(stepUpFresh({ stepUpAt: now - 6 * 60_000 }, now), false); // 6 min ago, past 5
});

test("the window is configurable via STEP_UP_MINUTES", () => {
  process.env["STEP_UP_MINUTES"] = "1";
  assert.equal(stepUpWindowMs(), 60_000);
  const now = 1_000_000;
  assert.equal(stepUpFresh({ stepUpAt: now - 90_000 }, now), false); // 90s ago, past 1 min
});

test("a bad STEP_UP_MINUTES falls back to the 5-minute default", () => {
  process.env["STEP_UP_MINUTES"] = "nonsense";
  assert.equal(stepUpWindowMs(), 5 * 60_000);
});

test("an impossible-travel flag raised AFTER the last step-up invalidates it", () => {
  const now = 1_000_000;
  const stepUpAt = now - 60_000; // 1 min ago — otherwise well within the fresh window
  assert.equal(stepUpFresh({ stepUpAt, impossibleTravelAt: stepUpAt + 1 }, now), false);
});

test("an impossible-travel flag raised BEFORE the last step-up does not invalidate it", () => {
  const now = 1_000_000;
  const stepUpAt = now - 60_000;
  assert.equal(stepUpFresh({ stepUpAt, impossibleTravelAt: stepUpAt - 1 }, now), true);
});

test("an impossible-travel flag with no step-up at all is still just 'never fresh'", () => {
  assert.equal(stepUpFresh({ impossibleTravelAt: Date.now() }, Date.now()), false);
});

/**
 * Enrolment re-auth freshness (security audit H1): adding a sign-in factor needs a recent proof of identity.
 */
test("reauthFresh: no session, or a session with no anchor at all, is stale", () => {
  assert.equal(reauthFresh(null, 1_000_000), false);
  assert.equal(reauthFresh({}, 1_000_000), false);
});

test("reauthFresh: a fresh login, step-up, or password re-check each satisfies it; a stale one does not", () => {
  const now = 10_000_000;
  for (const key of ["authAt", "stepUpAt", "reauthAt"] as const) {
    assert.equal(reauthFresh({ [key]: now - 60_000 }, now), true, `${key} 1 min ago is fresh`);
    assert.equal(reauthFresh({ [key]: now - 6 * 60_000 }, now), false, `${key} 6 min ago is stale`);
    assert.equal(reauthFresh({ [key]: now + 60_000 }, now), false, `${key} in the future is not trusted`);
  }
});

test("reauthFresh: an impossible-travel flag voids the login anchor outright, and any anchor stamped before it", () => {
  const now = 10_000_000;
  assert.equal(reauthFresh({ authAt: now - 1000, impossibleTravelAt: now - 5000 }, now), false, "a flagged login never counts");
  assert.equal(reauthFresh({ stepUpAt: now - 5000, impossibleTravelAt: now - 1000 }, now), false, "step-up predates the flag");
  assert.equal(reauthFresh({ reauthAt: now - 1000, impossibleTravelAt: now - 5000 }, now), true, "re-verified AFTER the flag");
});

test("a password re-check is NOT a step-up: reauthAt never satisfies stepUpFresh", () => {
  const now = 10_000_000;
  assert.equal(stepUpFresh({ reauthAt: now - 1000 } as { stepUpAt?: number }, now), false);
  assert.equal(stepUpFresh({ authAt: now - 1000 } as { stepUpAt?: number }, now), false);
});

test("reauthMethodFor: local sessions re-enter a password, everything else steps up through its provider", () => {
  assert.equal(reauthMethodFor({ local: true }), "password");
  assert.equal(reauthMethodFor({}), "step_up");
});
