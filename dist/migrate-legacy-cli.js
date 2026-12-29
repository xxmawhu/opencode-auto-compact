/**
 * npm postinstall entrypoint for legacy local-copy cleanup.
 *
 * Runs automatically on `npm install` / `npm update` / `opencode plugin add`.
 * Always exits 0: a read-only config directory must not fail package
 * installation, and the cleanup is re-evaluated on the next install or update.
 */
import { migrateLegacyInstall, resolveConfigDir } from "./legacy.js";
function main() {
    const result = migrateLegacyInstall(resolveConfigDir());
    if (result.status === "migrated") {
        process.stdout.write(`opencode-auto-compact: removed legacy local-copy artifacts: ${result.removed.join(", ")}\n`);
        return;
    }
    if (result.status === "blocked") {
        process.stdout.write(`opencode-auto-compact: legacy local-copy cleanup skipped in ${result.configDir} ` +
            `(config directory is not writable; ${result.remaining.length} artifact(s) remain)\n`);
    }
}
main();
//# sourceMappingURL=migrate-legacy-cli.js.map