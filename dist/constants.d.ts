/** Stable identifier used by both the v1 and the v2 entrypoint. */
export declare const PLUGIN_ID = "opencode-auto-compact";
/**
 * Fixed context threshold, in tokens.
 *
 * This value is a product requirement and is intentionally a compile-time
 * constant. It is never read from plugin options, environment variables or a
 * config file, so no caller can change when compaction happens.
 *
 * Why 200k: the product requires long contexts; 40k was rejected as too short
 * to be a useful working window. The published cost study
 * (`docs/cost-analysis.md`) walks the prompt trajectory to 1.0M tokens:
 * 200k costs $0.001432 per request ($1.4048 per 981-request task), against
 * $0.001191 at 100k, $0.006242 at 900k and $7.3931 with no compaction. A
 * longer window is paid for with a longer prompt on every request; a shorter
 * window saves conversation cost but compacts more often, and each compaction
 * resets the provider's prompt cache.
 *
 * Host timing: the host compacts natively at roughly 169k prompt tokens on
 * opencode 2.6.0 (measured across local session databases). A 200k threshold
 * sits above that point, so the host normally compacts first on the next
 * request and the plugin only compacts an idle session that already exceeds
 * 200k.
 */
export declare const COMPACT_THRESHOLD_TOKENS = 200000;
/** Merge window for the turn-end signals that report the same idle transition. */
export declare const IDLE_DEBOUNCE_MS = 2000;
/** Minimum gap between two compaction attempts for the same session. */
export declare const ATTEMPT_COOLDOWN_MS = 60000;
/** Gap kept after a successful compaction before another attempt is allowed. */
export declare const SUCCESS_COOLDOWN_MS = 60000;
/** Gap kept after a failed compaction before another attempt is allowed. */
export declare const FAILURE_COOLDOWN_MS = 60000;
/** Delay before the startup sweep, so the host finishes loading the session. */
export declare const STARTUP_SWEEP_DELAY_MS = 1000;
//# sourceMappingURL=constants.d.ts.map