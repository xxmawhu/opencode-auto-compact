/**
 * Process-wide activation guard.
 *
 * OpenCode 2.x loads the plugin once per process. This guard is a defense
 * layer, not the primary mechanism: if the plugin were evaluated twice, the
 * host would create two runtimes, two idle subscriptions and two compact calls
 * per idle session. The claim stops the second activation.
 *
 * The claim lives on `globalThis` rather than in a module-level variable so it
 * also covers duplicate entries that resolve to different module instances.
 *
 * Invariant: at most one activation is held per process. A released activation
 * can be claimed again, which keeps the cleanup path idempotent.
 */
export interface Activation {
    /** Release the claim; safe to call more than once. */
    release(): void;
}
/**
 * Claim the single runtime slot. Returns null when another entry already owns
 * it, in which case the caller must stay inert.
 */
export declare function claimActivation(): Activation | null;
//# sourceMappingURL=registry.d.ts.map