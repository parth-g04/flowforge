# HTTP API

Base URL `http://localhost:3000`. Interactive docs: **`/docs`** (Swagger UI), raw spec: `/docs/json`
(a snapshot is committed as [openapi.json](openapi.json); regenerate with
`pnpm --filter @flowforge/api openapi`). All bodies are JSON and validated with Zod; unknown fields
are rejected with `400 {"error":"validation failed","details":[{path,message}]}`.

Authentication: `Authorization: Bearer <access_token>` (15 min). The SSE route also accepts
`?access_token=` because `EventSource` cannot send headers.

| method | path | permission | notes |
|---|---|---|---|
| POST | `/auth/login` | public | `{tenant, email, password}` → access + refresh token |
| POST | `/auth/refresh` | public | rotates; reusing an old refresh token revokes the family |
| POST | `/auth/logout` | public | revokes the refresh-token family |
| GET | `/me` | any | current user |
| GET | `/definitions` | definitions:read | all versions (employees/approvers: published only) |
| POST | `/definitions` | definitions:write | `{definition}` → new DRAFT version (+ validation result) |
| GET | `/definitions/:id` | definitions:read | one version + validation |
| PUT | `/definitions/:id` | definitions:write | DRAFT only; key cannot change |
| POST | `/definitions/validate` | definitions:write | validate an unsaved definition |
| POST | `/definitions/:id/validate` | definitions:write | full checks incl. subworkflow references |
| POST | `/definitions/:id/publish` | definitions:write | `422` with `details` when invalid; published versions are immutable |
| POST | `/definitions/:id/archive` | definitions:write | no new instances; running ones continue |
| POST | `/instances` | instances:start | `{definition_key, version?, input}`; input checked against `input_schema` |
| GET | `/instances?status=&definition_key=&limit=&before=` | any | employees see their own / assigned instances |
| GET | `/instances/:id` | any (visibility) | instance + definition + timeline + human tasks + open tasks |
| POST | `/instances/:id/cancel` | initiator or admin | runs compensations, ends `CANCELLED` |
| GET | `/instances/:id/events` | any (visibility) | SSE; `Last-Event-ID` resume |
| GET | `/inbox` | any | open/escalated human tasks for me or my roles |
| POST | `/human-tasks/:id/decide` | assignee / role / admin | `{outcome, data?, comment?}`; data validated against the task form |
| POST | `/files` | any | `{filename, content_type, content_base64}` (≤ 5 MB; text, pdf, png, jpeg, webp, json) |
| GET | `/files/:id` | any (same tenant) | download |
| GET | `/audit?entity=&action=&from=&limit=` | audit:read (admin) | append-only audit log |
| GET | `/admin/users` · POST `/users` · PATCH `/users/:id` | users:manage (admin) | roles, manager, active |
| POST | `/tenants` | admin of the platform tenant | creates tenant + first admin |
| GET/POST | `/dev/clock`, `/dev/clock/advance` | admin, only with `FF_DEV_CLOCK=true` | fast-forward business time |
| GET | `/health`, `/ready`, `/metrics` | public | liveness, DB readiness, Prometheus |

Errors: `400` validation · `401` missing/invalid token · `403` permission · `404` not found
(including other tenants' ids — RLS makes them invisible) · `409` state conflict (e.g. already
decided, published version) · `422` invalid definition on publish.

## Walkthrough with curl

```bash
API=http://localhost:3000
login() { curl -s -XPOST $API/auth/login -H 'content-type: application/json' \
  -d "{\"tenant\":\"acme\",\"email\":\"$1\",\"password\":\"flowforge123\"}" | jq -r .access_token; }
EMP=$(login employee@acme.test); MGR=$(login manager@acme.test)

# start a leave request
ID=$(curl -s -XPOST $API/instances -H "authorization: Bearer $EMP" -H 'content-type: application/json' \
  -d '{"definition_key":"leave_request","input":{"employee_id":"employee@acme.test","days":2}}' | jq -r .id)

# live events (Ctrl-C to stop)
curl -N "$API/instances/$ID/events?access_token=$EMP" &

# the manager decides
TASK=$(curl -s $API/inbox -H "authorization: Bearer $MGR" | jq -r ".[] | select(.instance_id==\"$ID\") | .id")
curl -s -XPOST $API/human-tasks/$TASK/decide -H "authorization: Bearer $MGR" -H 'content-type: application/json' \
  -d '{"outcome":"approved","data":{"comment":"enjoy"}}'

curl -s $API/instances/$ID -H "authorization: Bearer $EMP" | jq '.status, [.timeline[] | {step_id, status}]'
```
