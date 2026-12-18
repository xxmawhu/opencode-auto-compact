// OpenCode v1 legacy local plugin entry. install.sh copies this file to
// <config>/plugin/opencode-auto-compact-<build id>.ts. The build id in the file
// name is what makes a host reload load this body again instead of the cached
// export of the previous entry. The built library lives outside both host scan
// directories, at <config>/opencode-auto-compact-lib/, so the host never loads
// it as an extra plugin entry.
//
// Both host generations read the default export and nothing else:
//
// - opencode 1.x calls `server(input)` and uses the returned hook table.
// - opencode 2.x requires a definition object and reads `id` / `setup`.
//
// The shared library already exports one object carrying `id`, `setup` and
// `server`, so this entry re-exports it unchanged instead of wrapping it in a
// function. A function default export fails the v2 contract with
// `SchemaError(Expected object at ["default"])`.
//
// Cache invalidation, two layers: the host re-evaluates the plugin after an
// install while the process keeps running, but every ES module stays cached by
// resolved URL — including this entry. install.sh therefore writes this file
// under a content-addressed name (`opencode-auto-compact-<build id>.ts`) and
// removes the older names, so the host resolves a new entry URL and runs this
// body again. A fixed entry name would keep the previous entry export forever
// (issue 62deadaa reopened `fixed -> open`).
//
// Inside the body, the library is content-addressed as well: a static import of
// a fixed library path would keep the first `constants.js` module instance, so a
// new threshold on disk would never take effect. install.sh writes the library
// into `lib-<build id>/` and records that id in `build-id`; this entry resolves
// the id at load time, so a new install yields a new module URL graph and the
// reload reads the installed constant. The two ids equal because both derive
// from the same built modules.
//
// Loading must never throw into the host: an unreadable or broken library
// degrades to an inert plugin with the same shape, so the host still loads
// cleanly and the failure stays observable instead of dropping the plugin.
// The pre-migration flat layout (`<lib>/index.mjs`) is tried when no marker
// exists; a static import cannot serve as the fallback because a missing file
// would reject the whole entry and the host would report "failed to load plugin"
// instead of running without compaction.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const LIB_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "opencode-auto-compact-lib");

/** Build id written by install.sh, or undefined when the marker is unreadable. */
function installedBuildId(): string | undefined {
  try {
    const id = readFileSync(join(LIB_ROOT, "build-id"), "utf8").trim();
    return /^[0-9a-f]{8,64}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

interface LibraryModule {
  default?: {
    id: string;
    setup(ctx: unknown): Promise<() => void>;
    server(input: unknown): Promise<unknown>;
  };
}

const inert = {
  id: "opencode-auto-compact",
  setup: (): Promise<() => void> => Promise.resolve(() => {}),
  server: (): Promise<unknown> => Promise.resolve({}),
};

const buildId = installedBuildId();
const candidates: string[] = [];
if (buildId) {
  candidates.push(
    `${pathToFileURL(join(LIB_ROOT, `lib-${buildId}`, "index.mjs")).href}?v=${buildId}`,
  );
}
candidates.push(pathToFileURL(join(LIB_ROOT, "index.mjs")).href);

let hybrid: typeof inert = inert;
for (const href of candidates) {
  try {
    const mod = (await import(href)) as LibraryModule;
    if (mod.default) {
      hybrid = mod.default;
      break;
    }
  } catch {
    hybrid = inert;
  }
}

export default hybrid;
