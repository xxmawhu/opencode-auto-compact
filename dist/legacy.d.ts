export declare const LEGACY_LIB_DIR = "opencode-auto-compact-lib";
export interface LegacyMigrationResult {
    status: "absent" | "clean" | "migrated" | "blocked";
    configDir: string;
    removed: string[];
    remaining: string[];
    reason?: string;
}
/** Resolve the OpenCode config directory using the same precedence as OpenCode. */
export declare function resolveConfigDir(env?: NodeJS.ProcessEnv, home?: string): string;
/** List the legacy artifacts that would be removed from `configDir`. */
export declare function findLegacyArtifacts(configDir: string): string[];
/**
 * Remove legacy local-copy artifacts from the OpenCode config directory.
 *
 * Only files owned by this plugin are removed: `plugin/opencode-auto-compact.ts`,
 * `plugin/opencode-auto-compact-*.ts` and `opencode-auto-compact-lib/`. Other
 * plugins, skills and `opencode.json` are left untouched.
 */
export declare function migrateLegacyInstall(configDir?: string): LegacyMigrationResult;
//# sourceMappingURL=legacy.d.ts.map