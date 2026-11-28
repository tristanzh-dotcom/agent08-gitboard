import type { LargeFile } from "./types.js";
export type RemoteBranchObservation = {
    state: "exists";
    oid: string;
} | {
    state: "missing" | "unknown";
    oid: null;
};
export type PushComparison = {
    state: "known";
    ahead: number;
    behind: number;
    subjects: string[];
} | {
    state: "missing_remote_object" | "unknown";
};
export interface GitProxy {
    statusPorcelain(repoPath: string): Promise<string>;
    lastCommit(repoPath: string): Promise<string>;
    diffStat(repoPath: string): Promise<string>;
    stashList(repoPath: string): Promise<string>;
    listLargeFiles(repoPath: string, thresholdBytes: number): Promise<LargeFile[]>;
    remoteBranchState?(repoPath: string, branch: string, remoteUrl: string): Promise<RemoteBranchObservation>;
    compareForPush?(repoPath: string, head: string, remoteOid: string | null): Promise<PushComparison>;
}
