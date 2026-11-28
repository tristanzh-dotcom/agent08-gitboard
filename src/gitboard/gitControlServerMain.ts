import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGitControlHttpServer } from "./gitControlHttpServer.js";
import { createGitControlService } from "./gitControlService.js";
import { createDefaultManifest } from "./manifest.js";

export interface GitControlListenConfig {
  host: string;
  port: number;
}

export function resolveGitControlListenConfig(env: Record<string, string | undefined>): GitControlListenConfig {
  const host = env.AGENT08_GIT_CONTROL_HOST ?? "127.0.0.1";
  const port = Number(env.AGENT08_GIT_CONTROL_PORT ?? "3108");
  if (!["127.0.0.1", "localhost", "::1"].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Agent08 Git Control requires a loopback host and valid port");
  }
  return { host, port };
}

export function resolveGitControlPaths(env: Record<string, string | undefined>) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  return {
    root,
    workspaceRoot: resolve(env.AGENT08_WORKSPACE_ROOT ?? dirname(root)),
    storageRoot: resolve(env.AGENT08_STORAGE_ROOT ?? resolve(root, "storage")),
  };
}

export function startGitControlServer(config = resolveGitControlListenConfig(process.env)): void {
  const { root, storageRoot, workspaceRoot } = resolveGitControlPaths(process.env);
  const service = createGitControlService({ root, storageRoot, manifest: createDefaultManifest(workspaceRoot) });
  const server = createGitControlHttpServer({ service });
  server.listen(config.port, config.host, () => {
    console.log(`agent08-git-control listening on http://${config.host}:${config.port}`);
  });
}

if (process.argv[1] && isEntryPoint(process.argv[1])) {
  startGitControlServer();
}

function isEntryPoint(entryPath: string): boolean {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entryPath);
  } catch {
    return false;
  }
}
