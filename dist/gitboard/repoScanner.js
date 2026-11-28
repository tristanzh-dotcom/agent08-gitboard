import { stat } from "node:fs/promises";
const realRepoPathProbe = {
    async exists(path) {
        try {
            return (await stat(path)).isDirectory();
        }
        catch {
            return false;
        }
    },
};
export class RepoScanner {
    git;
    pathProbe;
    constructor(git, pathProbe = realRepoPathProbe) {
        this.git = git;
        this.pathProbe = pathProbe;
    }
    async scanAll(manifest) {
        return Promise.all(manifest.targets.map((target) => this.scanOne(target)));
    }
    async scanOne(target) {
        try {
            const [status, lastCommit, diffStat, stashList] = await Promise.all([
                this.git.statusPorcelain(target.path),
                this.git.lastCommit(target.path),
                this.git.diffStat(target.path),
                this.git.stashList(target.path)
            ]);
            const parsedStatus = parseStatusPorcelain(status);
            const parsedCommit = parseLastCommit(lastCommit);
            const branch = normalizeBranch(parsedStatus.branch);
            const remoteTrackingBranch = branch ? `origin/${branch}` : null;
            const remote = branch && target.remote && this.git.remoteBranchState
                ? await this.git.remoteBranchState(target.path, branch, target.remote)
                : { state: "unknown", oid: null };
            const comparison = parsedStatus.head && remote.state !== "unknown" && this.git.compareForPush
                ? await this.git.compareForPush(target.path, parsedStatus.head, remote.oid)
                : null;
            const compared = comparison?.state === "known" ? comparison : null;
            const pushObservationReasonCode = comparison?.state === "missing_remote_object"
                ? "REMOTE_OID_NOT_LOCAL"
                : !compared && target.remote && branch && parsedCommit.sha !== null
                    ? "REMOTE_CHECK_FAILED"
                    : null;
            const upstreamState = determineUpstreamState({
                branch,
                upstream: parsedStatus.upstream,
                remoteBranchState: remote.state
            });
            return {
                id: target.id,
                observationState: "verified",
                observationReasonCode: null,
                path: target.path,
                remote: target.remote,
                exists: true,
                initializable: false,
                branch,
                upstream: parsedStatus.upstream,
                remoteTrackingBranch,
                remoteHasBranch: remote.state === "exists",
                upstreamState,
                ahead: compared?.ahead ?? parsedStatus.ahead,
                behind: compared?.behind ?? parsedStatus.behind,
                commitsToPushCount: compared?.ahead ?? 0,
                commitsToPushSubjects: compared?.subjects.slice(0, 5) ?? [],
                pushObservationReasonCode,
                lastCommit: parsedCommit,
                dirty: {
                    ...parsedStatus.dirty,
                    stashCount: countStashes(stashList),
                    largeFiles: []
                },
                diffStat: parseDiffStat(diffStat),
                healthScore: emptyHealthScore()
            };
        }
        catch (error) {
            if (isNotGitRepositoryError(error)) {
                return missingRepoSnapshot(target, await this.pathProbe.exists(target.path));
            }
            if (isMissingRepoError(error)) {
                return missingRepoSnapshot(target);
            }
            return unverifiedRepoSnapshot(target, await this.pathProbe.exists(target.path));
        }
    }
}
function parseStatusPorcelain(status) {
    const dirty = {
        added: [],
        modified: [],
        untracked: [],
        deleted: [],
        renamed: [],
        unmerged: [],
        stashCount: 0,
        largeFiles: []
    };
    let branch = null;
    let head = null;
    let upstream = null;
    let ahead = 0;
    let behind = 0;
    const zeroTerminated = status.includes("\0");
    const records = status.split(zeroTerminated ? "\0" : "\n");
    const renameOrigins = [];
    for (let index = 0; index < records.length; index += 1) {
        const line = records[index];
        if (line.startsWith("# branch.oid ")) {
            const oid = line.slice("# branch.oid ".length);
            if (/^[a-f0-9]{40}$/.test(oid))
                head = oid;
            continue;
        }
        if (line.startsWith("# branch.head ")) {
            branch = line.slice("# branch.head ".length);
            continue;
        }
        if (line.startsWith("# branch.upstream ")) {
            upstream = line.slice("# branch.upstream ".length);
            continue;
        }
        if (line.startsWith("# branch.ab ")) {
            const match = line.match(/\+(\d+)\s+-(\d+)/);
            if (match) {
                ahead = Number(match[1]);
                behind = Number(match[2]);
            }
            continue;
        }
        if (line.startsWith("? ")) {
            dirty.untracked.push(line.slice(2));
            continue;
        }
        if (line.startsWith("1 ")) {
            const parts = line.split(" ");
            const xy = parts[1] ?? "";
            const filePath = parts.slice(8).join(" ");
            if (!filePath)
                continue;
            if (xy.includes("D"))
                dirty.deleted.push(filePath);
            else if (xy.includes("A"))
                dirty.added.push(filePath);
            else if (/[MT]/.test(xy))
                dirty.modified.push(filePath);
            continue;
        }
        if (line.startsWith("2 ")) {
            const parts = line.split(" ");
            const path = parts.slice(9).join(" ");
            const [filePath, originalPath] = zeroTerminated ? [path, records[++index]] : path.split("\t");
            if (filePath)
                dirty.renamed.push(filePath);
            if (originalPath && parts[8]?.startsWith("R"))
                renameOrigins.push(originalPath);
            continue;
        }
        if (line.startsWith("u ")) {
            const filePath = line.split(" ").slice(10).join(" ");
            if (filePath)
                dirty.unmerged.push(filePath);
        }
    }
    const reported = new Set([...dirty.added, ...dirty.modified, ...dirty.deleted, ...dirty.renamed, ...dirty.untracked, ...dirty.unmerged]);
    dirty.deleted.push(...renameOrigins.filter((path) => !reported.has(path)));
    return { branch, head, upstream, ahead, behind, dirty };
}
function parseLastCommit(raw) {
    const trimmed = raw.trim();
    if (!trimmed) {
        return { sha: null, subject: null, authorDate: null };
    }
    const [sha = null, subject = null, authorDate = null] = trimmed.split("|");
    return { sha, subject, authorDate };
}
function parseDiffStat(raw) {
    return {
        filesChanged: numberBefore(raw, /(\d+)\s+files?\s+changed/),
        insertions: numberBefore(raw, /(\d+)\s+insertions?\(\+\)/),
        deletions: numberBefore(raw, /(\d+)\s+deletions?\(-\)/)
    };
}
function numberBefore(raw, pattern) {
    return Number(raw.match(pattern)?.[1] ?? 0);
}
function countStashes(raw) {
    return raw
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean).length;
}
function isMissingRepoError(error) {
    return (error instanceof Error &&
        /ENOENT|No such file|Unable to read current working directory/i.test(error.message));
}
function isNotGitRepositoryError(error) {
    return error instanceof Error && /not a git repository/i.test(error.message);
}
function missingRepoSnapshot(target, initializable = false) {
    return {
        id: target.id,
        observationState: "verified",
        observationReasonCode: null,
        path: target.path,
        remote: target.remote,
        exists: false,
        initializable,
        branch: null,
        upstream: null,
        remoteTrackingBranch: null,
        remoteHasBranch: false,
        upstreamState: "unknown",
        ahead: 0,
        behind: 0,
        commitsToPushCount: 0,
        commitsToPushSubjects: [],
        lastCommit: { sha: null, subject: null, authorDate: null },
        dirty: {
            added: [],
            modified: [],
            untracked: [],
            deleted: [],
            renamed: [],
            unmerged: [],
            stashCount: 0,
            largeFiles: []
        },
        diffStat: { filesChanged: 0, insertions: 0, deletions: 0 },
        healthScore: emptyHealthScore()
    };
}
function unverifiedRepoSnapshot(target, pathExists) {
    return {
        ...missingRepoSnapshot(target),
        observationState: "unverified",
        observationReasonCode: "REPO_SCAN_FAILED",
        exists: pathExists,
        initializable: false,
    };
}
function normalizeBranch(branch) {
    if (!branch || branch === "(detached)")
        return null;
    return branch;
}
function determineUpstreamState(input) {
    if (!input.branch)
        return "detached";
    if (input.remoteBranchState === "unknown")
        return "remote_check_failed";
    if (input.upstream && input.remoteBranchState === "exists")
        return "tracked";
    if (input.upstream && input.remoteBranchState === "missing")
        return "orphaned_upstream";
    if (!input.upstream && input.remoteBranchState === "exists")
        return "missing_upstream_remote_exists";
    if (!input.upstream && input.remoteBranchState === "missing")
        return "missing_upstream_remote_missing";
    return "unknown";
}
function emptyHealthScore() {
    return {
        total: 0,
        cleanliness: 0,
        commitFreshness: 0,
        binaryRatio: 0,
        conventionalCompliance: 0,
        reasons: []
    };
}
//# sourceMappingURL=repoScanner.js.map