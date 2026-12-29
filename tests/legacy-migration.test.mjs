// Legacy local-copy cleanup tests (issue 20261229-075806-77f419b3).
//
// `install.sh` used to copy `plugin/opencode-auto-compact-<build id>.ts` and
// `opencode-auto-compact-lib/` into the OpenCode config directory. After the
// switch to the npm package those artifacts are obsolete, but hosts keep
// scanning them (and a long-lived server with a stale cached config path logs
// `failed to load plugin`). The npm postinstall now removes them automatically
// when the config directory is writable and stays inert when it is read-only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { findLegacyArtifacts, migrateLegacyInstall, resolveConfigDir } from "../dist/legacy.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const CLI = join(ROOT, "dist", "migrate-legacy-cli.js");

function sandbox(prefix) {
  return mkdtempSync(join(ROOT, "tests", `.tmp-${prefix}-`));
}

function seedConfig(configDir) {
  const pluginDir = join(configDir, "plugin");
  const libDir = join(configDir, "opencode-auto-compact-lib");
  mkdirSync(join(libDir, "lib-f843047e2a77ad8cb7a57906d9d8e559"), { recursive: true });
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "opencode-auto-compact-f843047e2a77ad8cb7a57906d9d8e559.ts"),
    "// legacy\n",
  );
  writeFileSync(join(pluginDir, "opencode-auto-compact.ts"), "// legacy\n");
  writeFileSync(join(pluginDir, "issue-trigger.ts"), "// other plugin\n");
  writeFileSync(join(libDir, "build-id"), "f843047e2a77ad8cb7a57906d9d8e559\n");
  writeFileSync(
    join(libDir, "lib-f843047e2a77ad8cb7a57906d9d8e559", "index.mjs"),
    "export default {};\n",
  );
  writeFileSync(join(configDir, "opencode.json"), '{"plugins":["opencode-auto-compact"]}\n');
}

test("resolves the config directory with OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME, home fallback", () => {
  assert.equal(
    resolveConfigDir(
      { OPENCODE_CONFIG_DIR: "/custom/opencode", XDG_CONFIG_HOME: "/xdg" },
      "/home/u",
    ),
    "/custom/opencode",
  );
  assert.equal(resolveConfigDir({ XDG_CONFIG_HOME: "/xdg" }, "/home/u"), "/xdg/opencode");
  assert.equal(resolveConfigDir({}, "/home/u"), "/home/u/.config/opencode");
});

test("migrates legacy hashed entries and shared library while preserving other files", () => {
  const root = sandbox("legacy-clean");
  const configDir = join(root, "opencode");
  seedConfig(configDir);
  try {
    const before = findLegacyArtifacts(configDir);
    assert.equal(before.length, 3);

    const result = migrateLegacyInstall(configDir);
    assert.equal(result.status, "migrated");
    assert.equal(result.removed.length, 3);
    assert.deepEqual(result.remaining, []);

    assert.equal(existsSync(join(configDir, "plugin", "opencode-auto-compact.ts")), false);
    assert.equal(
      existsSync(
        join(configDir, "plugin", "opencode-auto-compact-f843047e2a77ad8cb7a57906d9d8e559.ts"),
      ),
      false,
    );
    assert.equal(existsSync(join(configDir, "opencode-auto-compact-lib")), false);

    assert.equal(
      readFileSync(join(configDir, "plugin", "issue-trigger.ts"), "utf8"),
      "// other plugin\n",
    );
    assert.equal(
      readFileSync(join(configDir, "opencode.json"), "utf8"),
      '{"plugins":["opencode-auto-compact"]}\n',
    );

    const again = migrateLegacyInstall(configDir);
    assert.equal(again.status, "clean");
    assert.deepEqual(again.removed, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing config directory and clean directory are no-ops", () => {
  const root = sandbox("legacy-absent");
  try {
    assert.equal(migrateLegacyInstall(join(root, "missing")).status, "absent");
    const cleanDir = join(root, "opencode");
    mkdirSync(join(cleanDir, "plugin"), { recursive: true });
    writeFileSync(join(cleanDir, "plugin", "issue-trigger.ts"), "// other\n");
    const result = migrateLegacyInstall(cleanDir);
    assert.equal(result.status, "clean");
    assert.equal(existsSync(join(cleanDir, "plugin", "issue-trigger.ts")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a read-only config directory reports blocked without throwing", () => {
  const root = sandbox("legacy-blocked");
  const configDir = join(root, "opencode");
  const pluginDir = join(configDir, "plugin");
  seedConfig(configDir);
  chmodSync(pluginDir, 0o555);
  try {
    const result = migrateLegacyInstall(configDir);
    assert.equal(result.status, "blocked");
    assert.ok(result.remaining.length >= 1);
    assert.ok(result.removed.length < 3);
    assert.equal(typeof result.reason, "string");
    // The shared library at the config root is still removable in this case.
    assert.equal(existsSync(join(configDir, "opencode-auto-compact-lib")), false);
  } finally {
    chmodSync(pluginDir, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

test("postinstall CLI cleans a writable config directory and exits 0", () => {
  const root = sandbox("legacy-cli");
  const configDir = join(root, "opencode");
  seedConfig(configDir);
  try {
    const result = spawnSync(process.execPath, [CLI], {
      encoding: "utf8",
      env: { ...process.env, OPENCODE_CONFIG_DIR: configDir },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /removed legacy local-copy artifacts/);
    assert.equal(existsSync(join(configDir, "opencode-auto-compact-lib")), false);
    assert.equal(existsSync(join(configDir, "plugin", "opencode-auto-compact.ts")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("postinstall CLI exits 0 when the config directory is read-only", () => {
  const root = sandbox("legacy-cli-blocked");
  const configDir = join(root, "opencode");
  const pluginDir = join(configDir, "plugin");
  seedConfig(configDir);
  chmodSync(pluginDir, 0o555);
  try {
    const result = spawnSync(process.execPath, [CLI], {
      encoding: "utf8",
      env: { ...process.env, OPENCODE_CONFIG_DIR: configDir },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /cleanup skipped/);
  } finally {
    chmodSync(pluginDir, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

test("the local-copy installer stays removed and the npm package ships the cleanup", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(existsSync(join(ROOT, "install.sh")), false);
  assert.equal(existsSync(join(ROOT, "install")), false);
  assert.deepEqual(pkg.files, ["dist", "README.md", "LICENSE"]);
  assert.equal(pkg.scripts.postinstall, "node dist/migrate-legacy-cli.js");
});
