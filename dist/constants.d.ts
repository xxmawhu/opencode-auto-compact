/** Stable identifier used by both the v1 and the v2 entrypoint. */
export declare const PLUGIN_ID = "opencode-auto-compact";
/**
 * Fixed context threshold, in tokens.
 *
 * This value is a product requirement and is intentionally a compile-time
 * constant. It is never read from plugin options, environment variables or a
 * config file, so no caller can change when compaction happens.
 *
 * Why 40k: the host compacts natively at roughly 165k-172k prompt tokens on
 * opencode 2.6.0 (82 of 93 host compactions across 134 local session
 * databases, 2026-11-19..12-17, fell in the 160k-170k bucket). 40k sits about
 * 125k below that observed trigger, so the plugin compacts first; the host
 * boundary would win only if a future build lowered its trigger below 40k.
 *
 * Cost evidence: the published cost study (`docs/cost-analysis.md`) walks the
 * prompt trajectory to 1.0M tokens. 40k is the cheapest point of the measured
 * threshold grid: $0.3654 per 1.0M-token task versus $0.4864 at 60k, $1.0148
 * at 150k and $6.2559 with no compaction. Replaying the 119 real tasks from
 * the same session databases gives $4.60 in total at 40k versus $13.12 at
 * 150k (-65%) and $85.64 with no compaction (-94.6%).
 *
 * Why not lower: 40k is 1.49x the measured median first prompt (26,876
 * tokens) and 2x the 20k post-compaction target, so the opening turn is never
 * compacted immediately and each compaction still leaves 20k of headroom.
 * The price is frequency: every one of the 119 replay tasks compacts at least
 * once at 40k (median 5 compactions, max 152), against a median of 0 at 150k.
 * Lower thresholds shrink that window further and raise the frequency.
 */
export declare const COMPACT_THRESHOLD_TOKENS = 40000;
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