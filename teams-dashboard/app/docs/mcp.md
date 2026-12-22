# Remote MCP server (`/mcp`)

Claude (and any MCP client) can read and add meetings and tasks in the team app. It acts as the person who connected it, with exactly that person's rights.

## Endpoints

| Path | What |
|---|---|
| `POST /mcp` | MCP over Streamable HTTP, stateless, JSON responses. Needs `Authorization: Bearer <token>`. |
| `/.well-known/oauth-protected-resource[/mcp]` | Protected-resource metadata (RFC 9728). The 401 from `/mcp` points here. |
| `/.well-known/oauth-authorization-server` | Authorization-server metadata (RFC 8414). |
| `POST /oauth/register` | Dynamic client registration (RFC 7591). Only redirect URIs in `MCP_REDIRECT_URIS`. |
| `GET/POST /oauth/authorize` | Consent page. Signed-out users go through `/login` and come back. |
| `POST /oauth/token` | `authorization_code` (PKCE S256 required) and `refresh_token` (rotating). |
| `POST /oauth/revoke` | Token revocation (RFC 7009). |

## Tools

| Tool | Kind | Notes |
|---|---|---|
| `list_people` | read-only | id, name, role, reports_to |
| `list_tasks` | read-only | filter `person_id`, `status` (open/done/all), `meeting_id` |
| `list_meetings` | read-only | newest first, filter `from`, `to`, `kind`; never confidential meetings |
| `create_meeting` | write | `title`, `date`, `decisions`, `notes`, `zoom_meeting_id` (unique), optional `kind` (leadteam, one-to-one, project) and `person_id` |
| `create_task` | write | `title`, `note`, `person_id`, `due_date`, `meeting_id`; the person gets the usual notification |

There are no delete or update tools.

## Rules

- **Permissions:** reads go through `filterRead`, writes through `writeDoc` → `checkWrite` (src/access.ts), the same path as the dashboard. A leader's token cannot see or create Lead Team meetings.
- **Confidential:** a meeting is confidential when its title contains "vertraulich" (or "confidential"), or it has `confidential: true` / `vertraulich: true` / a tag "vertraulich". Such meetings, and tasks that came from them, are never returned and cannot be linked to.
- **Zoom ids:** `zoom_meeting_id` is unique (database index `documents_meetings_zoom`). Use the meeting **instance UUID**; a recurring meeting (like the Monday Lead Team) keeps the same meeting number every week.
- **Write log:** every write (dashboard and MCP, allowed or rejected) goes to the `audit_log` table and to the server log as `audit {...}` with user and time. Query: `select at, login, source, action, collection, doc_id, outcome from audit_log order by at desc limit 50;`
- **Tokens:** access tokens 60 min, refresh tokens 30 days, rotated on every use; reusing an old refresh token revokes the whole chain. Codes, secrets and tokens are stored only as SHA-256 hashes. A disabled login stops working immediately.

## Settings (.env)

| Variable | Default |
|---|---|
| `MCP_REDIRECT_URIS` | `https://claude.ai/api/mcp/auth_callback` (comma-separated) |
| `MCP_ACCESS_TOKEN_MINUTES` | `60` |
| `MCP_REFRESH_TOKEN_DAYS` | `30` |

`APP_URL` must be the public URL (`https://team.heylifeapp.de`): it is the OAuth issuer and the resource.

## Tests

`npm test` runs the unit tests. The OAuth flow and the tools run against a real database only when a throwaway Postgres is given (it is wiped):

```
TEST_DATABASE_URL=postgres://hey:hey@localhost:5433/heytest npm test
```

## Connect in Claude

Settings → Connectors → Add custom connector → URL `https://team.heylifeapp.de/mcp`. Claude registers itself, opens the consent page, and the user signs in with their team-app login and clicks "Erlauben".
