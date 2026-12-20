/**
 * OpenCode v2 plugin entrypoint.
 *
 * The host reads the default export `{ id, setup }` and calls `setup(ctx)`
 * once, receiving a cleanup function.
 *
 * The default export is required by the host loader, which is the one
 * sanctioned exception to the named-exports convention.
 */
import { PLUGIN_ID } from "./constants.js";
import { setupV2 } from "./v2.js";
const plugin = {
    id: PLUGIN_ID,
    setup(ctx) {
        return setupV2(ctx);
    },
};
export default plugin;
export { PLUGIN_ID, COMPACT_THRESHOLD_TOKENS } from "./constants.js";
//# sourceMappingURL=index.js.map