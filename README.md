# A2A 1.0 Invoice Agent

This project implements the invoice-agent contract shown in the assignment.

## Submit this base URL

After deployment, submit the **base URL**, including the trailing slash:

`https://YOUR-SERVICE.onrender.com/a2a/`

Do not submit `/message:send`, `/tasks`, or the Agent Card URL.

Set this environment variable to the exact URL you submit:

`PUBLIC_BASE_URL=https://YOUR-SERVICE.onrender.com/a2a/`

The public Agent Card is served at:

`https://YOUR-SERVICE.onrender.com/.well-known/agent-card.json`

## Implemented A2A routes

- `GET /.well-known/agent-card.json`
- `POST /a2a/message:send`
- `GET /a2a/tasks/{id}`
- `GET /a2a/tasks`
- `POST /a2a/tasks/{id}:cancel`

Every route except the Agent Card requires:

- `Authorization: Bearer <opaque token>`
- `A2A-Version: 1.0`

Every POST requires:

- `Content-Type: application/a2a+json`

A2A responses use `application/a2a+json` and stay under 512 KiB.

## Lifecycle implemented

1. The initial invoice batch is processed in one batched AI call.
2. The server returns `{"task": Task}` in `TASK_STATE_INPUT_REQUIRED`.
3. The Task has one proposal artifact Part with media type:

   `application/vnd.ga5.invoice-action-proposals+json`

4. The initial Message remains in `task.history`.
5. A matching results continuation is checked against the stored principal,
   Task, context, batch, package ID, action ID, and action.
6. The Task becomes `TASK_STATE_COMPLETED`.
7. The proposal artifact remains and exactly one receipt artifact Part is added.
8. Only `ACCEPTED` proposals are placed in `executions`.
9. A canceled Task receives no final receipt artifact.
10. Cancel-versus-result uses one per-Task terminal lock.

## State, replay, and isolation

- SQLite WAL persistence.
- Bearer tokens are hashed; raw tokens are not stored.
- Each Bearer token is an isolated principal.
- Outsiders receive a generic 404 for another user's Task.
- Task listing returns only the authenticated principal's Tasks.
- Idempotency key: `(Bearer principal, messageId)`.
- The idempotency digest hashes recursively key-sorted compact JSON of the
  `message` only.
- Reordered JSON keys and configuration-only changes return the same Task.
- Reusing a message ID with changed semantic message content returns HTTP 409
  with `IDEMPOTENCY_CONFLICT`.
- Semantic package decisions are cached without batch, message, Task, context,
  action, or package delivery IDs, avoiding repeated model work on reused
  packages.
- Terminal Tasks are immutable.

## AI provider

The code works with an OpenAI-compatible chat-completions API. The included
Render configuration uses Groq.

Add this as a **secret** environment variable:

`GROQ_API_KEY=your_actual_key`

Keep these ordinary variables:

```text
AI_BASE_URL=https://api.groq.com/openai/v1
AI_MODEL=llama-3.3-70b-versatile
AI_BATCH_SIZE=12
AI_TIMEOUT_MS=38000
BASE_PATH=/a2a
STATE_DB_PATH=/var/data/a2a-invoice-agent.sqlite
PUBLIC_BASE_URL=https://YOUR-SERVICE.onrender.com/a2a/
```

The AI prompt treats invoice documents as untrusted data and requires exactly
three evidence references copied from each package. Model output is checked
against the typed action, facts, evidence, and rationale schema before storage.

A deterministic fallback preserves protocol validity if the provider fails,
but a configured AI key is required for strong decision accuracy.

## Deploy on Render

1. Extract `a2a-invoice-agent.zip`.
2. Create a GitHub repository.
3. Upload the files inside the `a2a-invoice-agent` folder to the repository root.
4. In Render, create a new Docker Web Service from the repository.
5. Add `GROQ_API_KEY` as a secret environment variable.
6. Add `PUBLIC_BASE_URL` after Render gives you the service hostname.
7. Save and redeploy.
8. Open the public Agent Card and verify:

   - `supportedInterfaces[0].url` equals the exact submitted base URL.
   - `protocolBinding` is `HTTP+JSON`.
   - `protocolVersion` is `1.0`.
   - `invoice_action_agent` is present.

9. Submit the `/a2a/` base URL.

The included `render.yaml` uses the public Agent Card as the health-check path.

### Durable disk

For state that survives service restarts and redeployments, attach a persistent
disk and mount it at `/var/data`. Without a persistent disk, Render's local
filesystem is ephemeral.

## Local test

Node.js 22.5 or newer is required because the project uses `node:sqlite`.

```bash
node --check server.js
node test.mjs
```

The included test verifies:

- public Agent Card
- missing-auth rejection
- initial `INPUT_REQUIRED` Task
- configuration-insensitive replay
- changed-content conflict
- cross-principal read and list isolation
- accepted result continuation
- completed Task with receipt artifact
- byte-equivalent terminal replay
- refusal to cancel a completed Task
