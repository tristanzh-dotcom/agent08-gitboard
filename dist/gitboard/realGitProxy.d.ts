import type { GitProxy, PushComparison, RemoteBranchObservation } from "./gitProxy.js";
import type { LargeFile } from "./types.js";
export declare class RealGitProxy implements GitProxy {
    statusPorcelain(repoPath: string): Promise<string>;
    lastCommit(repoPath: string): Promise<string>;
    diffStat(repoPath: string): Promise<string>;
    stashList(repoPath: string): Promise<string>;
    remoteBranchState(repoPath: string, branch: string, remoteUrl: string): Promise<RemoteBranchObservation>;
    compareForPush(repoPath: string, head: string, remoteOid: string | null): Promise<PushComparison>;
    listLargeFiles(repoPath: string, thresholdBytes: number): Promise<LargeFile[]>;
}
export declare function assertReadOnlyGitArgs(args: string[]): void;
