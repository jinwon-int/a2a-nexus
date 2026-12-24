/** JSON-RPC metadata a caller may use to choose what kind of task a request is about. */
import { BrokerError } from "../core/broker-error.js";
import type { A2AExchangeIntent } from "../core/types.js";

/** Intents accepted in `SendMessage` metadata and as a `ListTasks` filter. */
export const TASK_INTENTS: readonly A2AExchangeIntent[] = [
  "chat",
  "analyze",
  "verify",
  "backfill",
  "propose_patch",
  "propose_params",
  "validate_change",
  "apply_local_change",
  "promote_to_live",
  "rollback_live",
];

/**
 * #2591: a worker runs an analysis only when the task payload names an
 * analysis mode; a task with just `intent: "analyze"` is acknowledged and
 * finished without one. `metadata.analysisMode` lets a JSON-RPC sender ask for
 * it. The value picks a fixed payload and is never copied through, so this
 * path cannot set any other payload field. An unknown value, or a mode on
 * another intent, is refused: dropping it would bring the empty result back.
 *
 * The payload does not say `sourceOnly`: that flag promises source files, a
 * JSON-RPC message carries none, and a broker with task readiness `enforce`
 * refuses such a task (`source_projection_empty`). The message text is the
 * whole request.
 */
export function analysisPayloadFromMetadata(metadata: Record<string, unknown>, intent: string): Record<string, unknown> | undefined {
  const requested = metadata.analysisMode;
  if (requested === undefined) return undefined;
  if (requested !== "analysis-only") {
    throw new BrokerError("bad_request", "metadata.analysisMode must be analysis-only");
  }
  if (intent !== "analyze") {
    throw new BrokerError("bad_request", "metadata.analysisMode requires metadata.intent analyze");
  }
  return { mode: "analysis-only", noLive: true };
}
