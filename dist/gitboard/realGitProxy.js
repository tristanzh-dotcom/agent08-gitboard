import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
const ALLOWED_COMMANDS = new Set(["status", "log", "diff", "stash", "ls-remote", "rev-list", "cat-file", "remote"]);
const FULL_OID = /^[a-f0-9]{40}$/;
const IGNORED_DIRS = new Set([
    ".git",
    "node_modules",
    "dist",
    ".venv",
    "__pycache__",
    "coverage",
    "_archive",
    "_archive_legacy",
    ".cache",
    ".pytest_cache"
]);
export class RealGitProxy {
    async statusPorcelain(repoPath) {
        return runReadOnlyGit(repoPath, ["status", "--porcelain=v2", "--branch", "-z"]);
    }
    async lastCommit(repoPath) {
        try {
            return await runReadOnlyGit(repoPath, ["log", "-1", "--format=%h|%s|%aI"]);
        }
        catch (error) {
            if (error instanceof Error && /does not have any commits yet|no commits yet/i.test(error.message)) {
                return "";
            }
            throw error;
        }
    }
    async diffStat(repoPath) {
        try {
            return await runReadOnlyGit(repoPath, ["diff", "--stat", "HEAD"]);
        }
        catch (error) {
            if (error instanceof Error && /bad revision|ambiguous argument/i.test(error.message)) {
                return "";
            }
            throw error;
        }
    }
    async stashList(repoPath) {
        return runReadOnlyGit(repoPath, ["stash", "list"]);
    }
    async remoteBranchState(repoPath, branch, remoteUrl) {
        try {
            const [fetchUrl, pushUrl] = await Promise.all([
                runReadOnlyGit(repoPath, ["remote", "get-url", "--all", "origin"]),
                runReadOnlyGit(repoPath, ["remote", "get-url", "--push", "--all", "origin"]),
            ]);
            if (fetchUrl.trim() !== remoteUrl || pushUrl.trim() !== remoteUrl)
                return { state: "unknown", oid: null };
            const ref = `refs/heads/${branch}`;
            const output = await runReadOnlyGit(repoPath, ["ls-remote", "--heads", "origin", ref], 5_000);
            const matches = output.trim().split("\n").map((line) => line.split("\t")).filter(([, name]) => name === ref);
            if (matches.length === 0)
                return { state: "missing", oid: null };
            const oid = matches[0][0];
            if (matches.length === 1 && FULL_OID.test(oid))
                return { state: "exists", oid };
        }
        catch {
            return { state: "unknown", oid: null };
        }
        return { state: "unknown", oid: null };
    }
    async compareForPush(repoPath, head, remoteOid) {
        if (!FULL_OID.test(head) || (remoteOid !== null && !FULL_OID.test(remoteOid)))
            return { state: "unknown" };
        if (remoteOid !== null) {
            try {
                await runReadOnlyGit(repoPath, ["cat-file", "-e", `${remoteOid}^{commit}`]);
            }
            catch {
                return { state: "missing_remote_object" };
            }
        }
        try {
            const countArgs = remoteOid
                ? ["rev-list", "--left-right", "--count", `${remoteOid}...${head}`, "--"]
                : ["rev-list", "--count", head, "--"];
            const counts = (await runReadOnlyGit(repoPath, countArgs)).trim().split(/\s+/);
            if (counts.length !== (remoteOid ? 2 : 1) || !counts.every((value) => /^\d+$/.test(value))) {
                return { state: "unknown" };
            }
            const behind = remoteOid ? Number(counts[0]) : 0;
            const ahead = Number(counts.at(-1));
            const revision = remoteOid ? `${remoteOid}..${head}` : head;
            const subjects = ahead > 0
                ? (await runReadOnlyGit(repoPath, ["log", "--format=%s", "-5", revision, "--"])).split("\n").filter(Boolean)
                : [];
            return { state: "known", ahead, behind, subjects };
        }
        catch {
            return { state: "unknown" };
        }
    }
    async listLargeFiles(repoPath, thresholdBytes) {
        const results = [];
        await collectLargeFiles(repoPath, repoPath, thresholdBytes, results);
        return results.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
    }
}
export function assertReadOnlyGitArgs(args) {
    const [command, subcommand] = args;
    if (!command || !ALLOWED_COMMANDS.has(command)) {
        throw new Error(`git command is not read-only: ${args.join(" ")}`);
    }
    if (command === "stash" && subcommand !== "list") {
        throw new Error(`git command is not read-only: ${args.join(" ")}`);
    }
    if (command === "ls-remote" && !args.includes("--heads")) {
        throw new Error(`git command is not read-only: ${args.join(" ")}`);
    }
    if (command === "cat-file" && (subcommand !== "-e" || args.length !== 3 || !/^[a-f0-9]{40}\^\{commit\}$/.test(args[2]))) {
        throw new Error(`git command is not read-only: ${args.join(" ")}`);
    }
    if (command === "remote" && !["remote get-url --all origin", "remote get-url --push --all origin"].includes(args.join(" "))) {
        throw new Error(`git command is not read-only: ${args.join(" ")}`);
    }
    if (args.some((arg) => /^(?:add|commit|push|pull|checkout|reset|clean|rm|mv|apply|pop)$/.test(arg))) {
        throw new Error(`git command is not read-only: ${args.join(" ")}`);
    }
}
async function runReadOnlyGit(repoPath, args, timeout = 10_000) {
    assertReadOnlyGitArgs(args);
    const { stdout } = await execFileAsync("git", args, {
        cwd: repoPath,
        timeout,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
}
async function collectLargeFiles(root, dir, thresholdBytes, results) {
    const entries = await readdir(dir, { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
        if (entry.isDirectory() && IGNORED_DIRS.has(entry.name))
            return;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
            await collectLargeFiles(root, fullPath, thresholdBytes, results);
            return;
        }
        if (!entry.isFile())
            return;
        const fileStat = await stat(fullPath);
        if (fileStat.size > thresholdBytes) {
            results.push({ path: relative(root, fullPath), bytes: fileStat.size });
        }
    }));
}
//# sourceMappingURL=realGitProxy.js.map