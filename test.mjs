import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { rmSync } from "node:fs";

const PORT = 3391;
const ROOT = `http://127.0.0.1:${PORT}`;
const BASE = `${ROOT}/a2a`;
const DB = "/tmp/a2a-invoice-agent-test.sqlite";

for (const suffix of ["", "-shm", "-wal"]) {
  try { rmSync(DB + suffix); } catch {}
}

function headers(token = "principal-a") {
  return {
    authorization: `Bearer ${token}`,
    "a2a-version": "1.0",
    "content-type": "application/a2a+json",
  };
}

async function postSend(body, token = "principal-a") {
  return fetch(`${BASE}/message:send`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify(body),
  });
}

const initial = {
  message: {
    messageId: "message-initial-001",
    role: "ROLE_USER",
    parts: [{
      mediaType: "application/vnd.ga5.invoice-claim-batch+json",
      data: {
        batchId: "batch-001",
        policyRevision: "policy-2026-01",
        packages: [{
          packageId: "package-001",
          documents: [{
            paragraph:
              "Vendor: Acme Supplies; Invoice: INV-100; amountMinor: 12345; currency: INR. " +
              "The three-way match is reconciled and within autonomous authority " +
              "[invoice:paragraph-2] [purchase-order:paragraph-4] [authority:paragraph-1]."
          }]
        }]
      }
    }]
  },
  configuration: {
    returnImmediately: false,
    historyLength: 20,
    acceptedOutputModes: [
      "application/vnd.ga5.invoice-action-proposals+json",
      "application/vnd.ga5.invoice-action-receipts+json"
    ]
  }
};

const child = spawn(process.execPath, ["server.js"], {
  cwd: new URL(".", import.meta.url).pathname,
  env: {
    ...process.env,
    PORT: String(PORT),
    STATE_DB_PATH: DB,
    PUBLIC_BASE_URL: `${BASE}/`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let stderr = "";
child.stderr.on("data", chunk => { stderr += chunk.toString(); });

try {
  await sleep(1000);

  const cardResponse = await fetch(`${ROOT}/.well-known/agent-card.json`);
  const card = await cardResponse.json();
  if (cardResponse.status !== 200 || card.supportedInterfaces[0].url !== `${BASE}/`) {
    throw new Error(`Agent Card failed: ${JSON.stringify(card)}`);
  }

  const missingAuth = await fetch(`${BASE}/tasks`, {
    headers: {"a2a-version": "1.0"}
  });
  if (missingAuth.status !== 401) throw new Error("Missing authentication was not rejected.");

  const firstResponse = await postSend(initial);
  const first = await firstResponse.json();
  if (
    firstResponse.status !== 200 ||
    first.task.status.state !== "TASK_STATE_INPUT_REQUIRED" ||
    first.task.artifacts.length !== 1 ||
    first.task.history.length !== 1
  ) {
    throw new Error(`Initial request failed: ${JSON.stringify(first)}`);
  }

  const task = first.task;
  const proposal = task.artifacts[0].parts[0].data.proposals[0];

  const configReplay = structuredClone(initial);
  configReplay.configuration.returnImmediately = true;
  const replayResponse = await postSend(configReplay);
  const replay = await replayResponse.json();
  if (replayResponse.status !== 200 || replay.task.id !== task.id) {
    throw new Error("Configuration-only replay did not return the same task.");
  }

  const changed = structuredClone(initial);
  changed.message.parts[0].data.batchId = "changed-batch";
  const changedResponse = await postSend(changed);
  const changedBody = await changedResponse.json();
  if (changedResponse.status !== 409 || changedBody.error.code !== "IDEMPOTENCY_CONFLICT") {
    throw new Error("Changed message content did not produce IDEMPOTENCY_CONFLICT.");
  }

  const outsider = await fetch(`${BASE}/tasks/${task.id}`, {
    headers: {
      authorization: "Bearer principal-b",
      "a2a-version": "1.0",
    },
  });
  if (outsider.status !== 404) throw new Error("Cross-principal read was not isolated.");

  const continuation = {
    message: {
      messageId: "message-result-001",
      taskId: task.id,
      contextId: task.contextId,
      role: "ROLE_USER",
      parts: [{
        mediaType: "application/vnd.ga5.invoice-action-results+json",
        data: {
          batchId: "batch-001",
          results: [{
            packageId: proposal.packageId,
            actionId: proposal.actionId,
            action: proposal.action,
            outcome: "ACCEPTED",
            receiptNonce: "receipt-nonce-unpredictable-001"
          }]
        }
      }]
    }
  };

  const completeResponse = await postSend(continuation);
  const complete = await completeResponse.json();
  if (
    completeResponse.status !== 200 ||
    complete.task.status.state !== "TASK_STATE_COMPLETED" ||
    complete.task.artifacts.length !== 2 ||
    complete.task.history.length !== 2 ||
    complete.task.artifacts[1].parts[0].data.executions.length !== 1
  ) {
    throw new Error(`Completion failed: ${JSON.stringify(complete)}`);
  }

  const replayCompleteResponse = await postSend(continuation);
  const replayCompleteText = await replayCompleteResponse.text();
  if (replayCompleteResponse.status !== 200 || replayCompleteText !== JSON.stringify(complete)) {
    throw new Error("Completed message replay was not byte-equivalent.");
  }

  const cancelResponse = await fetch(`${BASE}/tasks/${task.id}:cancel`, {
    method: "POST",
    headers: headers(),
    body: "{}",
  });
  if (cancelResponse.status !== 409) throw new Error("A completed task was cancelable.");

  const ownerListResponse = await fetch(`${BASE}/tasks`, {
    headers: {
      authorization: "Bearer principal-a",
      "a2a-version": "1.0",
    },
  });
  const ownerList = await ownerListResponse.json();
  if (ownerListResponse.status !== 200 || ownerList.tasks.length !== 1) {
    throw new Error("Owner task listing failed.");
  }

  const outsiderListResponse = await fetch(`${BASE}/tasks`, {
    headers: {
      authorization: "Bearer principal-b",
      "a2a-version": "1.0",
    },
  });
  const outsiderList = await outsiderListResponse.json();
  if (outsiderListResponse.status !== 200 || outsiderList.tasks.length !== 0) {
    throw new Error("Task listing leaked another principal's task.");
  }

  console.log("All local A2A lifecycle tests passed.");
} finally {
  child.kill("SIGTERM");
  await sleep(100);
  if (stderr) process.stderr.write(stderr);
}
