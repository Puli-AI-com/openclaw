import { isEmbeddedPiRunActive } from "../agents/pi-embedded.js";
import { hasRunningHook } from "../agents/session-stops.js";
import type { SubagentRunRecord } from "../agents/subagent-registry.types.js";
import { listSubagentRunsUnder } from "../auto-reply/reply/abort.js";
import type { loadConfig } from "../config/config.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import type { resolveGatewaySessionStoreTarget } from "./session-utils.js";

type SessionRuntimeParams = {
  cfg: ReturnType<typeof loadConfig>;
  target: ReturnType<typeof resolveGatewaySessionStoreTarget>;
  sessionId?: string;
};

/**
 * What belongs to a session: the keys its queues and processes are filed under, and the sub-agent runs
 * below it (children and theirs). The one finder `sessions.stop` and `sessions.status` share, so a status
 * never misses what a stop would act on. Reads only.
 */
export function findSessionRuntime(params: SessionRuntimeParams) {
  const queueKeys = new Set<string>(params.target.storeKeys);
  queueKeys.add(params.target.canonicalKey);
  if (params.sessionId) {
    queueKeys.add(params.sessionId);
  }
  const subagentRuns: SubagentRunRecord[] = listSubagentRunsUnder(
    params.cfg,
    params.target.canonicalKey,
  );
  const childKeys = subagentRuns.map((run) => run.childSessionKey.trim());
  return { queueKeys: [...queueKeys], subagentRuns, childKeys };
}

export type SessionStatus = {
  running: boolean;
  /** A hook turn is dispatched for the session. */
  hook: boolean;
  /** The session's own agent run is active. */
  run: boolean;
  /** Keys of the sub-agent sessions whose run has not ended. */
  subagents: string[];
  /** Processes still running under the session or a sub-agent. */
  processes: number;
};

/** Whether anything is still running for a session, as `sessions.stop` would find it. Kills nothing. */
export function getSessionStatus(params: SessionRuntimeParams): SessionStatus {
  const { queueKeys, subagentRuns, childKeys } = findSessionRuntime(params);
  const supervisor = getProcessSupervisor();
  const subagents = subagentRuns.filter((run) => !run.endedAt).map((run) => run.childSessionKey);
  let processes = 0;
  for (const scopeKey of new Set([...queueKeys, ...childKeys])) {
    processes += supervisor.countScope(scopeKey);
  }
  const hook = hasRunningHook(params.target.canonicalKey);
  const run = params.sessionId ? isEmbeddedPiRunActive(params.sessionId) : false;
  return {
    running: hook || run || subagents.length > 0 || processes > 0,
    hook,
    run,
    subagents,
    processes,
  };
}
