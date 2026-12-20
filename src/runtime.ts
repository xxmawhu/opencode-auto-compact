import {
  ATTEMPT_COOLDOWN_MS,
  COMPACT_THRESHOLD_TOKENS,
  FAILURE_COOLDOWN_MS,
  IDLE_DEBOUNCE_MS,
  SUCCESS_COOLDOWN_MS,
} from "./constants.js";
import type { TokenSnapshot } from "./usage.js";

export type LogLevel = "info" | "warn" | "error";

export interface RuntimeLogger {
  log(level: LogLevel, message: string, extra?: Record<string, unknown>): void;
}

/** Host capabilities the runtime needs, isolated so tests can stub them. */
export interface CompactOps {
  /** Latest assistant token snapshot for a session, or null when unknown. */
  readSnapshot(sessionID: string): Promise<TokenSnapshot | null>;
  /** Ask the host to compact the session. Rejects on failure. */
  compact(sessionID: string, snapshot: TokenSnapshot): Promise<void>;
}

export interface IdleEvent {
  type?: string;
  data?: {
    sessionID?: string;
    status?: { type?: string };
  };
}

/**
 * Event types that mean "the turn finished, the session is no longer working".
 *
 * opencode 2.3.2 does not publish `session.idle` for a finished turn: a probe of
 * a complete turn on the real host received `session.execution.started`,
 * `session.step.ended` and `session.execution.succeeded`, and no idle event at
 * all (2026-11-18, `.var` event probe). Subscribing to the idle names alone is
 * therefore a permanent no-op on 2.x, so the execution terminal events are the
 * idle signal there. The idle names stay in the set for hosts that do emit them.
 */
const TURN_FINISHED_TYPES = new Set([
  "session.idle",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

interface SessionState {
  lastCheckAt: number;
  lastAttemptAt: number;
  lastSuccessAt: number;
  lastFailureAt: number;
}

/** Why a turn-end signal did not reach a token evaluation. */
type SuppressionReason =
  "debounce" | "in-flight" | "attempt-cooldown" | "success-cooldown" | "failure-cooldown";

export interface RuntimeDeps {
  readonly ops: CompactOps;
  readonly logger: RuntimeLogger;
  readonly now?: () => number;
}

export interface AutoCompactRuntime {
  /** Feed one host event into the runtime. Never throws. */
  onEvent(event: IdleEvent): Promise<void>;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createRuntime(deps: RuntimeDeps): AutoCompactRuntime {
  const now = deps.now ?? Date.now;
  const sessions = new Map<string, SessionState>();
  const inFlight = new Set<string>();

  function stateOf(sessionID: string): SessionState {
    const existing = sessions.get(sessionID);
    if (existing) return existing;
    const created: SessionState = {
      lastCheckAt: 0,
      lastAttemptAt: 0,
      lastSuccessAt: 0,
      lastFailureAt: 0,
    };
    sessions.set(sessionID, created);
    return created;
  }

  function noteSuppression(sessionID: string, reason: SuppressionReason): void {
    // INFO: one line per skipped turn-end signal. opencode publishes more than
    // one signal for a single finished turn, so this line is what separates
    // "the gate dropped it" from "the event stream delivered nothing at all" —
    // the distinction the first v2 regression left invisible.
    deps.logger.log("info", "turn-end signal suppressed", { sessionID, reason });
  }

  /** Evaluate one idle session and compact it only when the threshold is exceeded. */
  async function evaluate(sessionID: string): Promise<void> {
    const current = now();
    const state = stateOf(sessionID);

    // Every turn-end signal for the same turn describes one idle transition.
    if (current - state.lastCheckAt < IDLE_DEBOUNCE_MS) {
      noteSuppression(sessionID, "debounce");
      return;
    }
    state.lastCheckAt = current;

    if (inFlight.has(sessionID)) {
      noteSuppression(sessionID, "in-flight");
      return;
    }
    if (current - state.lastAttemptAt < ATTEMPT_COOLDOWN_MS) {
      noteSuppression(sessionID, "attempt-cooldown");
      return;
    }
    if (current - state.lastSuccessAt < SUCCESS_COOLDOWN_MS) {
      noteSuppression(sessionID, "success-cooldown");
      return;
    }
    if (current - state.lastFailureAt < FAILURE_COOLDOWN_MS) {
      noteSuppression(sessionID, "failure-cooldown");
      return;
    }

    inFlight.add(sessionID);
    try {
      const snapshot = await deps.ops.readSnapshot(sessionID);
      // INFO: one line per idle evaluation. Without it the host log cannot
      // distinguish "plugin inactive" from "session still under the fixed
      // threshold", which is what made the first v2 regression invisible.
      deps.logger.log("info", "idle session evaluated against the fixed threshold", {
        sessionID,
        effectiveTokens: snapshot?.effectiveTokens ?? null,
        thresholdTokens: COMPACT_THRESHOLD_TOKENS,
      });
      if (!snapshot || snapshot.effectiveTokens <= COMPACT_THRESHOLD_TOKENS) {
        return;
      }

      if (!snapshot.providerID || !snapshot.modelID) {
        // [log-review] warn downgraded from error: (1) older hosts may omit model
        // metadata, an expected message shape; (2) the next idle turn retries, so
        // nothing is lost and error would only add noise; (3) triggers when a
        // session is over the fixed threshold and its latest message has no
        // model, impact is one deferred compaction.
        deps.logger.log("warn", "session is over the compact threshold but the model is unknown", {
          sessionID,
          effectiveTokens: snapshot.effectiveTokens,
        });
        return;
      }

      state.lastAttemptAt = now();
      await deps.ops.compact(sessionID, snapshot);
      state.lastSuccessAt = now();
      deps.logger.log("info", "compacted an idle session over the fixed threshold", {
        sessionID,
        effectiveTokens: snapshot.effectiveTokens,
        thresholdTokens: COMPACT_THRESHOLD_TOKENS,
      });
    } catch (error) {
      state.lastFailureAt = now();
      deps.logger.log("error", "auto compaction failed", {
        sessionID,
        error: describeError(error),
      });
    } finally {
      inFlight.delete(sessionID);
    }
  }

  async function onEvent(event: IdleEvent): Promise<void> {
    try {
      const type = event?.type;
      if (type === "session.deleted") {
        const deleted = event.data?.sessionID;
        if (deleted) sessions.delete(deleted);
        return;
      }

      const isIdle =
        (typeof type === "string" && TURN_FINISHED_TYPES.has(type)) ||
        (type === "session.status" && event.data?.status?.type === "idle");
      if (!isIdle) return;

      const sessionID = event.data?.sessionID;
      if (!sessionID) return;
      await evaluate(sessionID);
    } catch (error) {
      // Hooks must never throw into the host.
      deps.logger.log("error", "event handling failed", { error: describeError(error) });
    }
  }

  return { onEvent };
}
