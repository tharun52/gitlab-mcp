import { pino } from "pino";
import {
  GITLAB_TOKEN_MAP,
  GITLAB_JWT_USERNAME_CLAIM,
} from "./config.js";

const logger = pino(
  {
    name: "gitlab-mcp-jwt-token-map",
    level: process.env.LOG_LEVEL || "info",
  },
  pino.destination(2)
);

/**
 * Parsed GITLAB_TOKEN_MAP ({ "<username>": "<glpat-...>", ... }), computed once
 * and cached. A parse failure logs a warning and is treated as an empty map so
 * every lookup simply misses (request falls through to unauthenticated).
 */
let cachedTokenMap: Record<string, string> | null = null;

function getTokenMap(): Record<string, string> {
  if (cachedTokenMap) return cachedTokenMap;

  if (!GITLAB_TOKEN_MAP) {
    cachedTokenMap = {};
    return cachedTokenMap;
  }

  try {
    const parsed = JSON.parse(GITLAB_TOKEN_MAP);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      cachedTokenMap = parsed as Record<string, string>;
    } else {
      logger.warn("GITLAB_TOKEN_MAP is not a JSON object; treating as empty");
      cachedTokenMap = {};
    }
  } catch (err) {
    logger.warn(
      `Failed to parse GITLAB_TOKEN_MAP as JSON; treating as empty: ${
        (err as Error).message
      }`
    );
    cachedTokenMap = {};
  }

  return cachedTokenMap;
}

/**
 * Decode the payload segment of a JWT without verifying its signature.
 * The gateway (e.g. AWS Bedrock AgentCore) has already validated the token,
 * so we only need the claims. Returns null if the token can't be decoded.
 */
function decodeJwtPayload(bearerToken: string): Record<string, unknown> | null {
  const segments = bearerToken.split(".");
  if (segments.length < 2) return null;

  try {
    const payloadJson = Buffer.from(segments[1], "base64url").toString("utf8");
    const payload = JSON.parse(payloadJson);
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      return payload as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Map a bearer JWT to a GitLab PAT via GITLAB_TOKEN_MAP.
 *
 * Resolution is map-aware: it inspects the configured username claim first
 * (GITLAB_JWT_USERNAME_CLAIM), then the common `preferred_username`, `email`,
 * and `sub` claims, and picks the FIRST claim whose value is actually a key in
 * the token map. This prevents an always-present claim like `sub` (a UUID) from
 * shadowing the real username and collapsing every user onto the default entry.
 *
 * When no claim value matches a map key (unknown user, or the username claim is
 * missing/misconfigured), falls back to the reserved `"default"` entry if the
 * map defines one — e.g. `{ "alice": "glpat-...", "default": "glpat-..." }`.
 *
 * @returns the user's mapped PAT, else the `"default"` PAT, else null (the
 *          token couldn't be decoded, or neither a user nor a default matched).
 */
export function mapJwtToPat(bearerToken: string): string | null {
  const payload = decodeJwtPayload(bearerToken);
  if (!payload) {
    logger.warn("mapJwtToPat: could not decode JWT payload; no PAT resolved");
    return null;
  }

  const tokenMap = getTokenMap();

  // De-dupe in case GITLAB_JWT_USERNAME_CLAIM is one of the defaults.
  const claimOrder = [
    ...new Set([
      GITLAB_JWT_USERNAME_CLAIM,
      "preferred_username",
      "email",
      "sub",
    ]),
  ];

  // Collect the string value present under each candidate claim.
  const candidates: { claim: string; value: string }[] = [];
  for (const claim of claimOrder) {
    const value = payload[claim];
    if (typeof value === "string" && value.length > 0) {
      candidates.push({ claim, value });
    }
  }

  // Map-aware: prefer the first candidate whose value is an actual map key,
  // honoring claim priority. A "default" key is NOT treated as a username match.
  const matched = candidates.find(
    (c) => c.value !== "default" && tokenMap[c.value]
  );
  if (matched) {
    logger.info(
      `mapJwtToPat: resolved user "${matched.value}" via claim "${matched.claim}"`
    );
    return tokenMap[matched.value];
  }

  // Nothing matched a map key. Fall back to "default" if present.
  const fallbackUser = candidates[0]?.value;
  if (tokenMap["default"]) {
    logger.warn(
      `mapJwtToPat: no map entry for ${
        fallbackUser ? `user "${fallbackUser}"` : "any username claim"
      } (checked claims: ${claimOrder.join(", ")}); using "default" PAT`
    );
    return tokenMap["default"];
  }

  logger.warn(
    `mapJwtToPat: no map entry for ${
      fallbackUser ? `user "${fallbackUser}"` : "any username claim"
    } and no "default" entry; no PAT resolved`
  );
  return null;
}
