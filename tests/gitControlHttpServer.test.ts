import type { Server } from "node:http";
import { Duplex } from "node:stream";
import { describe, expect, test, vi } from "vitest";
import { FinalizationError } from "../src/gitboard/finalizationContracts.js";
import {
  createGitControlHttpServer,
  dispatchGitControlHttpRequest,
  publicFinalizationOutcome,
  type GitControlHttpService,
} from "../src/gitboard/gitControlHttpServer.js";

describe("git control HTTP server", () => {
  test("enforces the local JSON boundary and returns complete 413 responses", async () => {
    const service = serviceFixture();
    const confirm = vi.fn(async () => ({ operationId: "op-1", confirmationToken: "token", expiresAt: "later" }));
    service.confirmFinalization = confirm;
    const server = createGitControlHttpServer({ service });
    const local = "127.0.0.1:3108";
    const web = "127.0.0.1:3000";
    const json = { "content-type": "Application/JSON; charset=utf-8" };
    const post = (headers: Record<string, string>, chunks: string[] = ["{}"], path = "/api/git-control/finalizations/op-1/confirm") =>
      postThroughHttpParser(server, path, { host: local, ...headers }, chunks);

    await expect(post(json)).resolves.toMatchObject({ status: 200, cache: "no-store" });
    await expect(post({ ...json, host: web, origin: `http://${web}`, "sec-fetch-site": "same-origin" })).resolves.toMatchObject({ status: 200 });
    await expect(post({ ...json, host: "audit.invalid", "x-forwarded-host": web })).resolves.toMatchObject({ status: 403 });
    await expect(post({ ...json, origin: "null" })).resolves.toMatchObject({ status: 403 });
    await expect(post({ ...json, origin: `http://${web}` })).resolves.toMatchObject({ status: 403 });
    await expect(post({ ...json, origin: `http://${local}`, "sec-fetch-site": "cross-site" })).resolves.toMatchObject({ status: 403 });
    await expect(post({ "content-type": "text/plain" })).resolves.toMatchObject({ status: 415 });
    await expect(post(json, ["{"])).resolves.toMatchObject({ status: 400 });
    await expect(post(json, ["[]"])).resolves.toMatchObject({ status: 400 });
    await expect(post(json, ["{}"], "/api/git-control/finalizations/%zz/confirm")).resolves.toMatchObject({ status: 400 });
    const tooLarge = { status: 413, body: { error: { code: "AGENT08_BODY_TOO_LARGE" } }, cache: "no-store" };
    await expect(post({ ...json, "content-length": "262145" }, [])).resolves.toEqual(tooLarge);
    await expect(post(json, Array.from({ length: 5 }, () => " ".repeat(65_536)))).resolves.toEqual(tooLarge);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  test("preserves typed missing records and distinguishes local and remote drift", async () => {
    const service = serviceFixture();
    service.repoDetail = async () => { throw new FinalizationError("FINALIZATION_REPOSITORY_NOT_ALLOWED"); };
    service.finalizationStatus = async () => { throw new FinalizationError("FINALIZATION_ATTEMPT_NOT_FOUND"); };
    await expect(dispatchGitControlHttpRequest(service, { method: "GET", path: "/api/git-control/repos/unknown" })).resolves.toMatchObject({ status: 404 });
    await expect(dispatchGitControlHttpRequest(service, { method: "GET", path: "/api/git-control/finalizations/unknown" })).resolves.toMatchObject({ status: 404 });
    const path = "/api/git-control/finalizations/op-1/execute";
    for (const [code, summary] of [
      ["FINALIZATION_BRANCH_DRIFT", /local repository, branch, or HEAD/],
      ["FINALIZATION_REMOTE_DRIFT", /remote destination or branch state/],
    ] as const) {
      service.executeFinalization = async () => { throw new FinalizationError(code); };
      await expect(dispatchGitControlHttpRequest(service, { method: "POST", path, body: { confirmationToken: "sample" } }))
        .resolves.toMatchObject({ status: 409, body: { error: { code, outcome: "proposal_stale", summary: expect.stringMatching(summary) } } });
    }
  });

  test("classifies validation and post-confirmation path drift as proposal outcomes", () => {
    expect(publicFinalizationOutcome("FINALIZATION_PATH_BLOCKED")).toBe("proposal_rejected");
    expect(publicFinalizationOutcome("FINALIZATION_PATH_NOT_FILE")).toBe("proposal_rejected");
    expect(publicFinalizationOutcome("FINALIZATION_SELECTED_PATHS_DRIFT")).toBe("proposal_stale");
  });

  test("exposes the canonical scan, safe repo detail, and exact finalization status DTOs", async () => {
    const service = serviceFixture();
    service.scan = async () => ({
      schemaVersion: 2,
      observation: { state: "verified", observedAt: "2026-08-19T00:00:00.000Z" },
      repositories: [],
    });
    service.repoDetail = async (repoId) => ({
      schemaVersion: 2,
      repository: { repoId, label: "Agent08 GitBoard" },
      stashCount: 0,
    });
    service.finalizationStatus = async (operationId) => finalizationStatusFixture(operationId);

    await expectJson(service, "GET", "/api/git-control/scan", 200, {
      schemaVersion: 2,
      observation: { state: "verified", observedAt: "2026-08-19T00:00:00.000Z" },
      repositories: [],
    });
    await expectJson(service, "GET", "/api/git-control/repos/agent08-gitboard", 200, {
      schemaVersion: 2,
      repository: { repoId: "agent08-gitboard", label: "Agent08 GitBoard" },
      stashCount: 0,
    });
    await expectJson(service, "GET", "/api/git-control/finalizations/op-1", 200, {
      schemaVersion: 2,
      operationId: "op-1",
      state: "ready",
      outcome: "ready_for_confirmation",
      resultCode: "FINALIZATION_PREPARED",
      attempt: {
        operation: "commit",
        repoId: "agent02-pvi",
        proposalSource: "codex",
        taskIntentId: "task-agent02-1",
        createdAt: "2026-08-01T00:00:00.000Z",
        completedAt: null,
      },
      plan: null,
      receipt: null,
    });
    await expectJson(service, "GET", "/api/git-control/identity", 200, {
      ok: true,
      agentId: "agent08",
      service: "git-control",
    });
  });

  test("uses the receipt as terminal status without exposing private plan or receipt fields", async () => {
    const service = serviceFixture();
    service.finalizationStatus = async () => ({
      operationId: "op-private-status",
      status: "succeeded",
      attempt: {
        schemaVersion: 1,
        operationId: "op-private-status",
        operation: "push",
        repoId: "agent02-pvi",
        proposalSource: "codex",
        taskIntentId: "task-agent02-publish",
        status: "succeeded",
        outcome: "ready_for_confirmation",
        resultCode: "FINALIZATION_PLAN_PREPARED",
        createdAt: "2026-08-01T00:00:00.000Z",
        completedAt: "2026-08-01T00:01:00.000Z",
      },
      plan: {
        schemaVersion: 1,
        operationId: "op-private-status",
        operation: "push",
        repoId: "agent02-pvi",
        canonicalRepoPath: "/sentinel/absolute/private-repository-path",
        branch: "main",
        expectedHead: "a".repeat(40),
        proposalSource: "codex",
        taskIntentId: "task-agent02-publish",
        remote: "origin",
        remoteUrl: "https://user:credential@github.example.invalid/private.git",
        remoteRef: "refs/heads/main",
        expectedRemoteOid: "b".repeat(40),
        confirmationToken: "confirmation-token-not-for-browser",
        rawSelectedFileContents: "private file contents not for browser output",
        createdAt: "2026-08-01T00:00:00.000Z",
        expiresAt: "2026-08-01T00:05:00.000Z",
      },
      receipt: {
        schemaVersion: 1,
        operationId: "op-private-status",
        operation: "push",
        repoId: "agent02-pvi",
        taskIntentId: "task-agent02-publish",
        status: "succeeded",
        resultCode: "PUSHED",
        beforeOid: "b".repeat(40),
        afterOid: "a".repeat(40),
        branch: "main",
        completedAt: "2026-08-01T00:01:00.000Z",
        outputSummary: "raw git output: credential=not-for-browser",
      },
    } as unknown as import("../src/gitboard/finalizationContracts.js").FinalizationStatus);

    const response = await dispatchGitControlHttpRequest(service, {
      method: "GET",
      path: "/api/git-control/finalizations/op-private-status",
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      schemaVersion: 2,
      operationId: "op-private-status",
      state: "succeeded",
      outcome: "pushed",
      resultCode: "PUSHED",
      attempt: {
        operation: "push",
        repoId: "agent02-pvi",
        proposalSource: "codex",
        taskIntentId: "task-agent02-publish",
        createdAt: "2026-08-01T00:00:00.000Z",
        completedAt: "2026-08-01T00:01:00.000Z",
      },
      plan: {
        operation: "push",
        repoId: "agent02-pvi",
        branch: "main",
        expectedHead: "a".repeat(40),
        expectedRemoteOid: "b".repeat(40),
        proposalSource: "codex",
        taskIntentId: "task-agent02-publish",
        createdAt: "2026-08-01T00:00:00.000Z",
        expiresAt: "2026-08-01T00:05:00.000Z",
      },
      receipt: {
        operation: "push",
        repoId: "agent02-pvi",
        taskIntentId: "task-agent02-publish",
        state: "succeeded",
        resultCode: "PUSHED",
        beforeOid: "b".repeat(40),
        afterOid: "a".repeat(40),
        branch: "main",
        completedAt: "2026-08-01T00:01:00.000Z",
      },
    });
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain("/sentinel/absolute/private-repository-path");
    expect(serialized).not.toContain("user:credential@github.example.invalid");
    expect(serialized).not.toContain("confirmation-token-not-for-browser");
    expect(serialized).not.toContain("private file contents not for browser output");
    expect(serialized).not.toContain("raw git output: credential=not-for-browser");
  });

  test("routes prepare, separate confirmation, and execution without exposing confirmation at prepare", async () => {
    const seen: unknown[] = [];
    const service = serviceFixture();
    service.prepareCommit = async (repoId, proposal) => {
      seen.push({ action: "prepareCommit", repoId, proposal });
      return { operationId: "op-commit", operation: "commit", repoId };
    };
    service.preparePush = async (repoId, proposal) => {
      seen.push({ action: "preparePush", repoId, proposal });
      return { operationId: "op-push", operation: "push", repoId };
    };
    service.confirmFinalization = async (operationId) => {
      seen.push({ action: "confirm", operationId });
      return { operationId, confirmationToken: "token-1", expiresAt: "2026-07-30T10:01:00.000Z" };
    };
    service.executeFinalization = async (operationId, confirmationToken) => {
      seen.push({ action: "execute", operationId, confirmationToken });
      return { operationId, status: "succeeded" };
    };
    service.finalizationStatus = async (operationId) => {
      if (operationId === "op-push") {
        return finalizationStatusFixture(operationId, "push");
      }
      if (seen.some((item) => (item as { action?: string }).action === "execute")) {
        return finalizationStatusFixture(operationId, "commit", "succeeded");
      }
      return finalizationStatusFixture(operationId, "commit");
    };

    await expectJson(
      service,
      "POST",
      "/api/git-control/repos/agent02-pvi/commit/prepare",
      200,
      publicStatusFixture("op-commit", "commit"),
      {
        selectedPaths: ["src/app.ts"],
        commitMessage: "feat: final proposal",
        expectedHead: "a".repeat(40),
        rationale: "Codex reviewed the diff",
        source: "codex",
        taskIntentId: "task-agent02-release",
        selectionDeclaration: "exact_paths",
      },
    );
    await expectJson(
      service,
      "POST",
      "/api/git-control/repos/agent02-pvi/push/prepare",
      200,
      publicStatusFixture("op-push", "push"),
      { expectedHead: "a".repeat(40), source: "manual" },
    );
    await expectJson(
      service,
      "POST",
      "/api/git-control/finalizations/op-commit/confirm",
      200,
      {
        schemaVersion: 2,
        operationId: "op-commit",
        state: "confirmed",
        confirmationToken: "token-1",
        expiresAt: "2026-07-30T10:01:00.000Z",
      },
    );
    await expectJson(
      service,
      "POST",
      "/api/git-control/finalizations/op-commit/execute",
      200,
      publicStatusFixture("op-commit", "commit", "succeeded"),
      { confirmationToken: "token-1" },
    );

    expect(seen).toEqual([
      {
        action: "prepareCommit",
        repoId: "agent02-pvi",
        proposal: {
          selectedPaths: ["src/app.ts"],
          commitMessage: "feat: final proposal",
          expectedHead: "a".repeat(40),
          rationale: "Codex reviewed the diff",
          source: "codex",
          taskIntentId: "task-agent02-release",
          selectionDeclaration: "exact_paths",
        },
      },
      {
        action: "preparePush",
        repoId: "agent02-pvi",
        proposal: { expectedHead: "a".repeat(40), source: "manual" },
      },
      { action: "confirm", operationId: "op-commit" },
      { action: "execute", operationId: "op-commit", confirmationToken: "token-1" },
    ]);
  });

  test("does not expose legacy development mutation or backend repair routes", async () => {
    const service = serviceFixture();
    for (const path of [
      "/api/git-control/repos/agent02-pvi/commit",
      "/api/git-control/repos/agent02-pvi/stash-rebase",
      "/api/git-control/repos/agent02-pvi/set-upstream/prepare",
      "/api/git-control/repos/agent02-pvi/bootstrap-push",
      "/api/git-control/repos/agent02-pvi/init/prepare",
      "/api/git-control/backend/agent04/start",
      "/api/git-control/backend/agent06/restart",
    ]) {
      await expectJson(service, "POST", path, 404, { error: { code: "NOT_FOUND" } }, {});
    }
  });

  test("productizes finalization errors without leaking raw content", async () => {
    const service = serviceFixture();
    service.prepareCommit = async () => {
      throw new FinalizationError(
        "FINALIZATION_SECRET_DETECTED",
        "private.txt: token=https://secret@example.invalid",
      );
    };

    const response = await dispatchGitControlHttpRequest(service, {
      method: "POST",
      path: "/api/git-control/repos/agent02-pvi/commit/prepare",
      body: { selectedPaths: ["private.txt"], commitMessage: "test" },
    });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: {
        code: "FINALIZATION_SECRET_DETECTED",
        outcome: "proposal_rejected",
        title: "Proposal rejected",
        summary: "The proposal does not satisfy the finalization contract.",
        suggestedAction: "Correct the proposal, then prepare it again.",
      },
    });
    expect(JSON.stringify(response.body)).not.toContain("secret@example");
  });

  test("returns the bounded stale-proposal outcome with its operation ID", async () => {
    const service = serviceFixture();
    service.prepareCommit = async () => {
      throw new FinalizationError(
        "FINALIZATION_SELECTED_STATE_DRIFT",
        "private.txt: token=https://secret@example.invalid",
        "op-stale",
      );
    };

    const response = await dispatchGitControlHttpRequest(service, {
      method: "POST",
      path: "/api/git-control/repos/agent02-pvi/commit/prepare",
      body: {
        selectedPaths: ["src/app.ts"],
        commitMessage: "feat: final proposal",
        expectedHead: "a".repeat(40),
        source: "codex",
      },
    });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: {
        code: "FINALIZATION_SELECTED_STATE_DRIFT",
        operationId: "op-stale",
        outcome: "proposal_stale",
        title: "Proposal needs refresh",
        summary: "The approved selected paths or content changed before finalization.",
        suggestedAction: "Ask Codex to prepare a new proposal, then review and confirm it.",
      },
    });
    expect(JSON.stringify(response.body)).not.toContain("secret@example");
  });

  test("rejects an unrecognized proposal source", async () => {
    const response = await dispatchGitControlHttpRequest(serviceFixture(), {
      method: "POST",
      path: "/api/git-control/repos/agent02-pvi/push/prepare",
      body: { source: "operator" },
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: {
        code: "FINALIZATION_PROPOSAL_SOURCE_INVALID",
        outcome: "proposal_rejected",
        title: "Proposal rejected",
        summary: "The proposal does not satisfy the finalization contract.",
        suggestedAction: "Correct the proposal, then prepare it again.",
      },
    });
  });

  test("fails closed with an unverified canonical scan envelope", async () => {
    const service = serviceFixture();
    service.scan = async () => {
      throw new Error("fatal: https://token@example.invalid/private.git");
    };
    const response = await dispatchGitControlHttpRequest(service, {
      method: "GET",
      path: "/api/git-control/scan",
    });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      schemaVersion: 2,
      observation: {
        state: "unverified",
        observedAt: null,
        reasonCode: "AGENT08_SCAN_FAILED",
      },
      repositories: [],
    });
    expect(JSON.stringify(response.body)).not.toContain("token@example");
  });
});

function serviceFixture(): GitControlHttpService {
  return {
    async scan() {
      return {};
    },
    async repoDetail() {
      return {};
    },
    async prepareCommit() {
      return {};
    },
    async preparePush() {
      return {};
    },
    async confirmFinalization() {
      return {};
    },
    async executeFinalization() {
      return {};
    },
    async finalizationStatus() {
      return finalizationStatusFixture("op-default");
    },
  };
}

function finalizationStatusFixture(
  operationId: string,
  operation: "commit" | "push" = "commit",
  status: "ready" | "succeeded" = "ready",
): import("../src/gitboard/finalizationContracts.js").FinalizationStatus {
  return {
    operationId,
    status,
    attempt: {
      schemaVersion: 1,
      operationId,
      operation,
      repoId: "agent02-pvi",
      proposalSource: "codex",
      taskIntentId: "task-agent02-1",
      status,
      outcome: status === "succeeded" ? (operation === "commit" ? "committed" : "pushed") : "ready_for_confirmation",
      resultCode: status === "succeeded" ? (operation === "commit" ? "COMMITTED" : "PUSHED") : "FINALIZATION_PREPARED",
      createdAt: "2026-08-01T00:00:00.000Z",
      completedAt: status === "succeeded" ? "2026-08-01T00:01:00.000Z" : null,
    },
    plan: null,
    receipt: null,
  };
}

function publicStatusFixture(
  operationId: string,
  operation: "commit" | "push",
  status: "ready" | "succeeded" = "ready",
): unknown {
  return {
    schemaVersion: 2,
    operationId,
    state: status,
    outcome: status === "succeeded" ? (operation === "commit" ? "committed" : "pushed") : "ready_for_confirmation",
    resultCode: status === "succeeded" ? (operation === "commit" ? "COMMITTED" : "PUSHED") : "FINALIZATION_PREPARED",
    attempt: {
      operation,
      repoId: "agent02-pvi",
      proposalSource: "codex",
      taskIntentId: "task-agent02-1",
      createdAt: "2026-08-01T00:00:00.000Z",
      completedAt: status === "succeeded" ? "2026-08-01T00:01:00.000Z" : null,
    },
    plan: null,
    receipt: null,
  };
}

async function expectJson(
  service: GitControlHttpService,
  method: string,
  path: string,
  status: number,
  expected: unknown,
  body?: Record<string, unknown>,
): Promise<void> {
  const response = await dispatchGitControlHttpRequest(service, { method, path, body });
  expect(response.status).toBe(status);
  expect(response.headers["content-type"]).toMatch(/^application\/json\b/);
  expect(response.body).toEqual(expected);
}

function postThroughHttpParser(server: Server, path: string, headers: Record<string, string>, chunks: string[]) {
  return new Promise<{ status: number; body: unknown; cache: string | undefined }>((resolve, reject) => {
    let wireResponse = "";
    const socket = Object.assign(new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        wireResponse += chunk.toString("utf8");
        callback();
      },
    }), {
      localPort: 3108,
      setTimeout() { return this; },
      destroySoon(this: Duplex) { this.end(); },
    });
    socket.once("error", reject);
    socket.once("finish", () => {
      try {
        const [head, body] = wireResponse.split("\r\n\r\n", 2);
        resolve({ status: Number(head.split(" ")[1]), cache: head.match(/cache-control: (.+)/i)?.[1], body: JSON.parse(body) });
      } catch (error) {
        reject(error);
      }
      socket.destroy();
    });
    const chunked = !("content-length" in headers);
    const fields = { ...headers, connection: "close", ...(chunked ? { "transfer-encoding": "chunked" } : {}) };
    server.emit("connection", socket);
    socket.push(`POST ${path} HTTP/1.1\r\n${Object.entries(fields).map(([name, value]) => `${name}: ${value}`).join("\r\n")}\r\n\r\n`);
    for (const chunk of chunks) socket.push(chunked ? `${Buffer.byteLength(chunk).toString(16)}\r\n${chunk}\r\n` : chunk);
    if (chunked) socket.push("0\r\n\r\n");
  });
}
