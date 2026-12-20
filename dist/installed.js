/**
 * Reads the threshold stored in the installed `constants.js`.
 *
 * The loaded module and the file on disk normally agree because each installed
 * package version ships one `dist/constants.js`. If they disagree, the host is
 * still running an older module instance — the state that produced "activation
 * logged, old threshold in use" and stayed silent until a restart. Activation
 * compares both values so that state is visible in the log.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
export function installedThresholdTokens() {
    try {
        const source = readFileSync(fileURLToPath(new URL("./constants.js", import.meta.url)), "utf8");
        const match = /COMPACT_THRESHOLD_TOKENS\s*=\s*([0-9_]+)/.exec(source);
        const raw = match?.[1];
        return raw === undefined ? null : Number(raw.replace(/_/g, ""));
    }
    catch {
        return null;
    }
}
//# sourceMappingURL=installed.js.map