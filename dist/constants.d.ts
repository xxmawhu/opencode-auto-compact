/** Stable identifier used by both the v1 and the v2 entrypoint. */
export declare const PLUGIN_ID = "opencode-auto-compact";
/**
 * Fixed context threshold, in tokens.
 *
 * This value is a product requirement and is intentionally a compile-time
 * constant. It is never read from plugin options, environment variables or a
 * config file, so no caller can change when compaction happens.
 *
 * The value must stay below the host's native auto-compaction trigger. On
 * opencode 2.6.0 the host compacts natively at roughly 165k-172k prompt tokens
 * regardless of the advertised model window: of 93 host auto compactions
 * recorded across 134 local session databases (2026-11-19..12-17), 82 fell in
 * the 160k-170k bucket while the models declared 1M-token windows. The former
 * 200k value was therefore unreachable and the plugin never fired on this
 * host. 150k keeps an 18k margin below the observed trigger.
 */
export declare const COMPACT_THRESHOLD_TOKENS = 150000;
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