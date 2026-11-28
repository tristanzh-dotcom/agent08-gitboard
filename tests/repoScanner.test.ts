import { describe, expect, test, vi } from "vitest";
import { createDefaultManifest } from "../src/gitboard/manifest.js";
import { RepoScanner } from "../src/gitboard/repoScanner.js";
import type { GitProxy } from "../src/gitboard/gitProxy.js";

const head = "a".repeat(40);
const remoteOid = "b".repeat(40);

const fakeGit: GitProxy = {
  async statusPorcelain(_repoPath) {
    return [
      `# branch.oid ${head}`,
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +2 -1"
    ].join("\n");
  },
  async lastCommit(_repoPath) {
    return "abcdef1|docs: restore repo split state|2026-06-18T15:00:00.000Z";
  },
  async diffStat(_repoPath) {
    return "3 files changed, 20 insertions(+), 4 deletions(-)";
  },
  async stashList(_repoPath) {
    return "";
  },
  async listLargeFiles(_repoPath, _thresholdBytes) {
    return [];
  }
};

describe("RepoScanner M1 multi-repo dashboard scan", () => {
  test("scans every registered manifest target in order", async () => {
    const manifest = createDefaultManifest("/Users/tristanzh/agent");
    const scanner = new RepoScanner(fakeGit);

    const snapshots = await scanner.scanAll(manifest);

    expect(manifest.version).toBe(2);
    expect(snapshots.map((snapshot) => snapshot.id)).toEqual(manifest.targets.map((target) => target.id));
    expect(manifest.targets).toContainEqual(
      expect.objectContaining({
        id: "agent11-fishtank-monitor",
        agent: "Agent11",
        path: "/Users/tristanzh/agent/agent11-fishtank-monitor",
        remote: "https://github.com/tristanzh-dotcom/agent11-fishtank-monitor.git",
        visibility: "private",
      }),
    );
    expect(manifest.targets).toContainEqual(
      expect.objectContaining({
        id: "agent11-fishtank-extension",
        agent: "Agent11",
        ownerId: "agent11",
        kind: "business",
        lifecycle: "active",
        label: "Fishtank Extension",
        path: "/Users/tristanzh/agent/agent11-fishtank-extension",
        remote: "",
        visibility: "local",
      }),
    );
    expect(manifest.targets).toContainEqual(
      expect.objectContaining({
        id: "web-platform",
        ownerId: "agent00",
        kind: "platform",
        lifecycle: "active",
      }),
    );
    expect(manifest.targets).toContainEqual(
      expect.objectContaining({
        id: "agent12-fishtank-3dtwin",
        agent: "Agent12",
        label: "Fishtank 3D Twin",
        path: "/Users/tristanzh/agent/agent12-fishtank-3Dtwin",
        remote: "https://github.com/tristanzh-dotcom/agent12-fishtank-3dtwin.git",
        visibility: "private",
      }),
    );
    expect(manifest.targets).toContainEqual(
      expect.objectContaining({
        id: "agent13-esp-reminder",
        agent: "Agent13",
        label: "ESP Reminder",
        path: "/Users/tristanzh/agent/agent13-esp-reminder",
        remote: "https://github.com/tristanzh-dotcom/agent13-esp-reminder.git",
        visibility: "private",
      }),
    );
    expect(manifest.targets).toContainEqual(
      expect.objectContaining({
        id: "home-platform",
        agent: null,
        label: "Home Platform",
        path: "/Users/tristanzh/agent/home-platform",
        remote: "https://github.com/tristanzh-dotcom/home-platform.git",
        visibility: "private",
      }),
    );
    expect(manifest.targets).toContainEqual(
      expect.objectContaining({
        id: "agent14-ppt2html",
        agent: "Agent14",
        label: "PPT/PDF to Editable HTML",
        path: "/Users/tristanzh/agent/agent14-ppt2html",
        remote: "https://github.com/tristanzh-dotcom/agent14-ppt2html.git",
        visibility: "private",
      }),
    );
    expect(manifest.targets).toContainEqual(
      expect.objectContaining({
        id: "homeview-bj",
        agent: "Agent15",
        ownerId: "agent15",
        kind: "business",
        lifecycle: "active",
        label: "共用代码 · HomeView",
        path: "/Users/tristanzh/agent/HomeView",
        remote: "",
        visibility: "local",
      }),
    );
    expect(snapshots[0]).toMatchObject({
      branch: "main",
      upstream: "origin/main",
      ahead: 2,
      behind: 1,
      lastCommit: {
        sha: "abcdef1",
        subject: "docs: restore repo split state",
        authorDate: "2026-06-18T15:00:00.000Z"
      }
    });
  });

  test("marks an existing non-Git directory as initializable", async () => {
    const nonGitDirectory: GitProxy = {
      async statusPorcelain() {
        throw new Error("fatal: not a git repository (or any of the parent directories): .git");
      },
      async lastCommit() {
        return "";
      },
      async diffStat() {
        return "";
      },
      async stashList() {
        return "";
      },
      async listLargeFiles() {
        return [];
      },
    };
    const scanner = new RepoScanner(nonGitDirectory, { exists: async () => true });
    const [snapshot] = await scanner.scanAll({
      version: 1,
      root: "/Users/tristanzh/agent",
      generatedAt: "2026-07-16T00:00:00.000Z",
      targets: [
        {
          id: "agent11-fishtank-monitor",
          agent: "Agent11",
          label: "Fishtank Monitor",
          path: "/Users/tristanzh/agent/agent11-fishtank-monitor",
          remote: "",
          visibility: "local",
          required: true,
        },
      ],
    });

    expect(snapshot).toMatchObject({
      id: "agent11-fishtank-monitor",
      observationState: "verified",
      observationReasonCode: null,
      exists: false,
      initializable: true,
      branch: null,
      upstream: null,
    });
  });

  test("isolates an unreadable repository without misreporting it as missing or scanning filesystem large files", async () => {
    const listLargeFiles = vi.fn(async () => []);
    const git: GitProxy = {
      async statusPorcelain(repoPath) {
        if (repoPath.endsWith("blocked")) {
          throw new Error("fatal: Unable to create '.git/index.lock': File exists");
        }
        return [
          "# branch.head main",
          "# branch.upstream origin/main",
          "# branch.ab +0 -0",
        ].join("\n");
      },
      async lastCommit() {
        return "abcdef1|feat: healthy|2026-08-19T00:00:00.000Z";
      },
      async diffStat() {
        return "";
      },
      async stashList() {
        return "";
      },
      listLargeFiles,
      remoteBranchState: vi.fn(async () => ({ state: "exists" as const, oid: remoteOid })),
    };
    const scanner = new RepoScanner(git, { exists: async () => true });

    const snapshots = await scanner.scanAll({
      version: 1,
      root: "/workspace",
      generatedAt: "2026-08-19T00:00:00.000Z",
      targets: [
        {
          id: "blocked",
          agent: null,
          label: "Blocked",
          path: "/workspace/blocked",
          remote: "",
          visibility: "local",
          required: true,
        },
        {
          id: "healthy",
          agent: null,
          label: "Healthy",
          path: "/workspace/healthy",
          remote: "",
          visibility: "local",
          required: true,
        },
      ],
    });

    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toMatchObject({
      id: "blocked",
      observationState: "unverified",
      observationReasonCode: "REPO_SCAN_FAILED",
      exists: true,
    });
    expect(snapshots[1]).toMatchObject({
      id: "healthy",
      observationState: "verified",
      observationReasonCode: null,
      exists: true,
    });
    expect(listLargeFiles).not.toHaveBeenCalled();
    expect(git.remoteBranchState).not.toHaveBeenCalled();
  });

  test("marks upstream null as missing upstream when origin branch exists", async () => {
    const git = {
      ...fakeGit,
      async statusPorcelain(_repoPath: string) {
        return [`# branch.oid ${head}`, "# branch.head main"].join("\n");
      },
      async remoteBranchState(_repoPath, branch) {
        expect(branch).toBe("main");
        return { state: "exists", oid: remoteOid };
      },
      async compareForPush(_repoPath, localHead, base) {
        expect(localHead).toBe(head);
        expect(base).toBe(remoteOid);
        return { state: "known", ahead: 1, behind: 0, subjects: ["untracked upstream"] };
      }
    } satisfies GitProxy;
    const scanner = new RepoScanner(git);

    const [snapshot] = await scanner.scanAll(createDefaultManifest("/Users/tristanzh/agent"));

    expect(snapshot).toMatchObject({
      upstream: null,
      remoteTrackingBranch: "origin/main",
      remoteHasBranch: true,
      upstreamState: "missing_upstream_remote_exists",
      commitsToPushCount: 1,
      commitsToPushSubjects: ["untracked upstream"]
    });
  });

  test("marks configured upstream as orphaned when origin branch is unreachable", async () => {
    const git = {
      ...fakeGit,
      async statusPorcelain(_repoPath: string) {
        return ["# branch.head main", "# branch.upstream origin/main", "# branch.ab +0 -0"].join("\n");
      },
      async remoteBranchState(_repoPath, branch) {
        expect(branch).toBe("main");
        return { state: "missing", oid: null };
      }
    } satisfies GitProxy;
    const scanner = new RepoScanner(git);

    const [snapshot] = await scanner.scanAll(createDefaultManifest("/Users/tristanzh/agent"));

    expect(snapshot).toMatchObject({
      upstream: "origin/main",
      remoteTrackingBranch: "origin/main",
      remoteHasBranch: false,
      upstreamState: "orphaned_upstream"
    });
  });

  test("marks remote probe failures separately from missing upstream branches", async () => {
    const git = {
      ...fakeGit,
      async statusPorcelain(_repoPath: string) {
        return [
          "# branch.head main",
          "# branch.upstream origin/main",
          "# branch.ab +0 -0",
          "1 .M N... 100644 100644 100644 abcdef1234567890 abcdef1234567890 workflows/mantou-dog/mcht_app.py"
        ].join("\n");
      },
      async remoteBranchState(_repoPath: string, branch: string) {
        expect(branch).toBe("main");
        return { state: "unknown", oid: null };
      }
    } satisfies GitProxy;
    const scanner = new RepoScanner(git);

    const [snapshot] = await scanner.scanAll(createDefaultManifest("/Users/tristanzh/agent"));

    expect(snapshot).toMatchObject({
      upstream: "origin/main",
      remoteTrackingBranch: "origin/main",
      remoteHasBranch: false,
      upstreamState: "remote_check_failed",
      dirty: {
        modified: ["workflows/mantou-dog/mcht_app.py"]
      }
    });
  });

  test("reports no commits to publish when upstream and remote branch are missing", async () => {
    const git = {
      ...fakeGit,
      async statusPorcelain(_repoPath: string) {
        return [`# branch.oid ${head}`, "# branch.head main"].join("\n");
      },
      async lastCommit() { return ""; },
      async remoteBranchState(_repoPath, branch) {
        expect(branch).toBe("main");
        return { state: "missing", oid: null };
      }
    } satisfies GitProxy;
    const scanner = new RepoScanner(git);

    const [snapshot] = await scanner.scanAll(createDefaultManifest("/Users/tristanzh/agent"));

    expect(snapshot).toMatchObject({
      upstreamState: "missing_upstream_remote_missing",
      remoteHasBranch: false,
      commitsToPushCount: 0,
      commitsToPushSubjects: []
    });
  });

  test("caps candidate commit subjects to five entries", async () => {
    const git = {
      ...fakeGit,
      async statusPorcelain(_repoPath: string) {
        return [`# branch.oid ${head}`, "# branch.head main"].join("\n");
      },
      async remoteBranchState() { return { state: "missing", oid: null }; },
      async compareForPush(_repoPath, localHead, base) {
        expect(localHead).toBe(head);
        expect(base).toBeNull();
        return { state: "known", ahead: 7, behind: 0, subjects: ["one", "two", "three", "four", "five", "six"] };
      }
    } satisfies GitProxy;
    const scanner = new RepoScanner(git);

    const [snapshot] = await scanner.scanAll(createDefaultManifest("/Users/tristanzh/agent"));

    expect(snapshot.commitsToPushSubjects).toEqual(["one", "two", "three", "four", "five"]);
    expect(snapshot.commitsToPushCount).toBe(7);
  });
});
