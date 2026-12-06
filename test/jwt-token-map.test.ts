/**
 * JWT -> PAT mapping unit tests
 *
 * Verifies mapJwtToPat resolves a bearer JWT to a GitLab PAT via
 * GITLAB_TOKEN_MAP, keyed by the configured username claim.
 */

// Config is read at module load, so set env BEFORE importing the module.
process.env.GITLAB_JWT_TOKEN_MAP = "true";
process.env.GITLAB_TOKEN_MAP = JSON.stringify({
  alice: "glpat-aaaaaaaaaaaaaaaaaaaa",
  default: "glpat-dddddddddddddddddddd",
});
// leave GITLAB_JWT_USERNAME_CLAIM unset -> defaults to "cognito:username"

import { test, describe, before } from "node:test";
import assert from "node:assert";

// Dynamically imported after env is set, so config.ts reads our test env.
// (Static `import` statements are hoisted and would run before the env
// assignments above.)
let mapJwtToPat: (bearerToken: string) => string | null;

/** Build an unsigned JWT (header.payload.signature) with the given claims. */
function makeJwt(claims: Record<string, unknown>): string {
  const b64 = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.sig`;
}

describe("mapJwtToPat", () => {
  before(async () => {
    ({ mapJwtToPat } = await import("../jwt-token-map.js"));
  });

  test("maps a known cognito:username to its PAT", () => {
    const jwt = makeJwt({ "cognito:username": "alice" });
    assert.strictEqual(mapJwtToPat(jwt), "glpat-aaaaaaaaaaaaaaaaaaaa");
  });

  test("falls back to the default entry for a user not in the map", () => {
    const jwt = makeJwt({ "cognito:username": "bob" });
    assert.strictEqual(mapJwtToPat(jwt), "glpat-dddddddddddddddddddd");
  });

  test("returns null for a malformed bearer token", () => {
    assert.strictEqual(mapJwtToPat("not-a-jwt"), null);
    assert.strictEqual(mapJwtToPat(""), null);
    assert.strictEqual(mapJwtToPat("a.b.c"), null);
  });

  test("falls back to preferred_username / email / sub claims", () => {
    assert.strictEqual(
      mapJwtToPat(makeJwt({ preferred_username: "alice" })),
      "glpat-aaaaaaaaaaaaaaaaaaaa"
    );
    assert.strictEqual(
      mapJwtToPat(makeJwt({ email: "alice" })),
      "glpat-aaaaaaaaaaaaaaaaaaaa"
    );
    assert.strictEqual(
      mapJwtToPat(makeJwt({ sub: "alice" })),
      "glpat-aaaaaaaaaaaaaaaaaaaa"
    );
  });

  test("falls back to the default entry when no username claim is present", () => {
    assert.strictEqual(
      mapJwtToPat(makeJwt({ foo: "bar" })),
      "glpat-dddddddddddddddddddd"
    );
  });
});
