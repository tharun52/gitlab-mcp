# Multi-User Support (JWT → PAT mapping)

Run **one shared GitLab MCP server** behind a JWT-validating gateway (e.g. AWS
Bedrock AgentCore with a Cognito authorizer) and have it act as a **different
GitLab user per request**. The gateway validates a per-user JWT and forwards the
`Authorization: Bearer <jwt>` header; the server decodes that JWT, reads a
username claim, and swaps in that user's GitLab Personal Access Token (PAT) for
all downstream GitLab API calls.

No reverse proxy, no AWS SDK, no Secrets Manager — the mapping is a static
env-var JSON table.

---

## How it works

```
┌────────┐   JWT (Cognito)    ┌──────────────┐  Authorization: Bearer <jwt>   ┌─────────────┐
│  User  │ ─────────────────▶ │  AgentCore   │ ─────────────────────────────▶ │  MCP server │
└────────┘                    │  (validates  │                                │             │
                              │   the JWT)   │                                │ decode JWT  │
                              └──────────────┘                                │ read claim  │
                                                                              │ → map → PAT │
                                                                              └──────┬──────┘
                                                                                     │ Private-Token: <glpat>
                                                                                     ▼
                                                                              ┌─────────────┐
                                                                              │   GitLab    │
                                                                              └─────────────┘
```

1. **AgentCore authenticates the human** — it validates the Cognito JWT against
   the user pool before the request ever reaches the server.
2. **The server authorizes as that human** — it decodes the (already-trusted)
   JWT *without verifying the signature again*, reads the username claim, looks
   it up in `GITLAB_TOKEN_MAP`, and uses the matching PAT.
3. The resolved PAT is used for **every** GitLab call in that request — reads
   *and* writes alike. The PAT's own GitLab scopes/project access are the hard
   boundary on what each user can do.

**Mental model:** the token map is the bridge between two identity systems
(Cognito users ↔ GitLab users), and `GITLAB_JWT_USERNAME_CLAIM` is the join key.
Get that claim name wrong and everyone collapses onto the `default` entry.

---

## Environment variables

### New — added by this feature

These three are the only variables introduced for multi-user support
(see `config.ts`). Everything else below already existed in the upstream server.

| Variable | Example | Purpose |
|---|---|---|
| `GITLAB_JWT_TOKEN_MAP` | `true` | Master switch for the JWT-decode-and-swap logic. When off, an incoming Bearer token is treated normally (and a raw Cognito JWT would be rejected by GitLab). |
| `GITLAB_TOKEN_MAP` | `{"tharune":"glpat-…","selvadharani":"glpat-…","default":"glpat-…"}` | The username → PAT table. Every user you want to serve must be a key. The optional `"default"` key is the fallback PAT for any authenticated-but-unmapped user. **If this var is unset, the JWT logic is skipped entirely and the server falls back to `GITLAB_PERSONAL_ACCESS_TOKEN`.** |
| `GITLAB_JWT_USERNAME_CLAIM` | `username` | Which JWT claim is the map key. **Set this to `username` for Cognito access tokens.** Default is `cognito:username`, which only exists on Cognito *ID* tokens — using it with access tokens makes every user resolve to `default`. |

**Claim resolution order:** the server checks
`GITLAB_JWT_USERNAME_CLAIM` → `preferred_username` → `email` → `sub` and picks
the first value that is actually a key in `GITLAB_TOKEN_MAP`. If none match, it
falls back to the `"default"` entry (and logs a warning naming the user it
couldn't find). Each request logs its resolution, e.g.:

```
mapJwtToPat: resolved user "tharune" via claim "username"
mapJwtToPat: no map entry for user "chowdri" (checked claims: username, preferred_username, email, sub); using "default" PAT
```

### Pre-existing — reused by this feature

These were already part of the server; multi-user mode depends on them but did
not introduce them.

| Variable | Example | Role in multi-user mode |
|---|---|---|
| `REMOTE_AUTHORIZATION` | `true` | **Master switch for per-request header auth.** Required — without it `parseAuthHeaders` → `mapJwtToPat` never runs. |
| `STREAMABLE_HTTP` | `true` | `REMOTE_AUTHORIZATION` requires the Streamable HTTP transport (incompatible with SSE/stdio). |
| `OAUTH_STATELESS_MODE` | `true` | Seals session auth into the `Mcp-Session-Id` so any instance can serve it. Required on AgentCore so cold starts / autoscaling don't drop in-memory sessions (which otherwise cause a transport-level `400`). |
| `OAUTH_STATELESS_SECRET` | 32+ byte base64url | AEAD key for the sealed session id. Must be identical across all instances and stable across deploys. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. |
| `GITLAB_API_URL` | `https://gitlab.example.com/api/v4` | GitLab host. Needs the `/api/v4` suffix for self-managed. |
| `GITLAB_PERSONAL_ACCESS_TOKEN` | `glpat-…` | Only used as the fallback token when `GITLAB_TOKEN_MAP` is unset. Not needed when the map is set. |
| `GITLAB_ALLOWED_PROJECT_IDS` | `7341` | Optional hard project allowlist. Any other project is denied with an instant error (not an auth failure). Omit for no restriction. |
| `HOST` / `PORT` | `0.0.0.0` / `8000` | Container bind address/port. |

### AgentCore runtime configuration (not container env)

These live on the AgentCore runtime, not in the container's environment, but the
whole chain breaks without them:

| Setting | Why it's required |
|---|---|
| `authorizerConfiguration.customJWTAuthorizer` | Points at the Cognito pool `discoveryUrl` + `allowedClients`. Validates the JWT *before* it reaches the server — which is exactly why the server does not re-verify the signature. |
| `requestHeaderConfiguration.requestHeaderAllowlist: ["Authorization"]` | Without this, AgentCore **strips** the `Authorization` header and the server receives no token at all. Mandatory and easy to forget. |

---

## Minimal recipe

The non-obvious variables that *specifically* enable multi-user (everything else
you would have in any deployment):

```bash
# New (this feature)
GITLAB_JWT_TOKEN_MAP=true
GITLAB_TOKEN_MAP={"user1":"glpat-...","user2":"glpat-...","default":"glpat-..."}
GITLAB_JWT_USERNAME_CLAIM=username        # critical for Cognito ACCESS tokens

# Pre-existing, but required for the flow
REMOTE_AUTHORIZATION=true
STREAMABLE_HTTP=true
OAUTH_STATELESS_MODE=true                 # survive AgentCore cold starts / scaling
OAUTH_STATELESS_SECRET=<32+ byte base64url secret>
GITLAB_API_URL=https://gitlab.example.com/api/v4
```

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Every user gets the **same** token ("another user's token"), deterministically per login | The logged-in user isn't a key in `GITLAB_TOKEN_MAP`, so they fall back to `default` | Add the user to the map, or confirm which `username` the JWT carries (check the `mapJwtToPat` log line) |
| **Everyone** resolves to `default` | `GITLAB_JWT_USERNAME_CLAIM` is wrong (e.g. default `cognito:username` with Cognito access tokens) | Set `GITLAB_JWT_USERNAME_CLAIM=username` |
| Server receives no token / `401 Missing Authorization` | AgentCore is stripping the header | Add `Authorization` to the runtime's `requestHeaderAllowlist` |
| Transport-level `400` after a while / under load | In-memory session lost on cold start or cross-instance routing | Enable `OAUTH_STATELESS_MODE` + set a shared `OAUTH_STATELESS_SECRET` |
| A specific project fails instantly (1–6 ms error) | `GITLAB_ALLOWED_PROJECT_IDS` doesn't include that project | Add the project id, or remove the var |
| Commits authored by a bot user, not the human | The map holds **group/project** access tokens (tied to a bot user) | Use **personal** access tokens for per-human attribution |

---

## Security notes

- The server **does not verify the JWT signature** — it trusts that the gateway
  (AgentCore's Cognito authorizer) already did. Only deploy behind a gateway
  that validates the JWT. Never expose this server directly to untrusted
  clients in this mode.
- `GITLAB_TOKEN_MAP` contains live PATs. Treat it as a secret: never commit it,
  and prefer injecting it via the runtime's environment/secret configuration.
- The `default` PAT governs every unmapped user (reads *and* writes). If you use
  it as a catch-all, scope it to least privilege.