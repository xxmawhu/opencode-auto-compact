/**
 * Automatic cleanup of legacy local-copy installations.
 *
 * Before the npm package, `install.sh` copied an entry file into
 * `<config>/plugin/opencode-auto-compact-<build id>.ts` and a shared library
 * into `<config>/opencode-auto-compact-lib/`. Those files are no longer
 * produced, but existing hosts keep scanning them: a long-lived server that
 * cached the old config path fails to load the stale entry and logs
 * `failed to load plugin` on every rescan. The npm install lifecycle calls
 * `migrateLegacyInstall()` once so the hand-off to the npm package removes the
 * old artifacts without asking the user to run anything by hand.
 *
 * The directory may be a read-only bind mount owned by the config owner
 * (shared AI-user setups). Cleanup is best effort by design: a read-only
 * directory returns `blocked` with the remaining paths and never throws, so
 * plugin installation itself cannot fail because of a stale config mount.
 * The writable install/release chain that owns the config directory performs
 * the deletion on the source side.
 */
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const LEGACY_LIB_DIR = "opencode-auto-compact-lib";
const LEGACY_ENTRY = "opencode-auto-compact.ts";
const LEGACY_ENTRY_PREFIX = "opencode-auto-compact-";

export interface LegacyMigrationResult {
  status: "absent" | "clean" | "migrated" | "blocked";
  configDir: string;
  removed: string[];
  remaining: string[];
  reason?: string;
}

/** Resolve the OpenCode config directory using the same precedence as OpenCode. */
export function resolveConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const explicit = env.OPENCODE_CONFIG_DIR?.trim();
  if (explicit) return explicit;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg || join(home, ".config");
  return join(base, "opencode");
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function legacyEntryNames(pluginDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(pluginDir);
  } catch {
    return [];
  }
  return names
    .filter(
      (name) =>
        name === LEGACY_ENTRY || (name.startsWith(LEGACY_ENTRY_PREFIX) && name.endsWith(".ts")),
    )
    .sort();
}

/** List the legacy artifacts that would be removed from `configDir`. */
export function findLegacyArtifacts(configDir: string): string[] {
  const artifacts: string[] = [];
  const pluginDir = join(configDir, "plugin");
  for (const name of legacyEntryNames(pluginDir)) {
    artifacts.push(join(pluginDir, name));
  }
  const libDir = join(configDir, LEGACY_LIB_DIR);
  if (pathExists(libDir)) artifacts.push(libDir);
  return artifacts;
}

/**
 * Remove legacy local-copy artifacts from the OpenCode config directory.
 *
 * Only files owned by this plugin are removed: `plugin/opencode-auto-compact.ts`,
 * `plugin/opencode-auto-compact-*.ts` and `opencode-auto-compact-lib/`. Other
 * plugins, skills and `opencode.json` are left untouched.
 */
export function migrateLegacyInstall(
  configDir: string = resolveConfigDir(),
): LegacyMigrationResult {
  if (!existsSync(configDir)) {
    return { status: "absent", configDir, removed: [], remaining: [] };
  }

  const artifacts = findLegacyArtifacts(configDir);
  if (artifacts.length === 0) {
    return { status: "clean", configDir, removed: [], remaining: [] };
  }

  const removed: string[] = [];
  const remaining: string[] = [];
  const reasons: string[] = [];
  for (const path of artifacts) {
    try {
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
    } catch (error) {
      remaining.push(path);
      reasons.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (remaining.length === 0) {
    return { status: "migrated", configDir, removed, remaining };
  }
  return {
    status: "blocked",
    configDir,
    removed,
    remaining,
    ...(reasons.length > 0 ? { reason: reasons[0] } : {}),
  };
}
