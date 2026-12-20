import { type V2Context } from "./v2.js";
export interface AutoCompactPlugin {
    readonly id: string;
    setup(ctx: V2Context | undefined): Promise<() => void>;
}
declare const plugin: AutoCompactPlugin;
export default plugin;
export { PLUGIN_ID, COMPACT_THRESHOLD_TOKENS } from "./constants.js";
export type { V2Context } from "./v2.js";
//# sourceMappingURL=index.d.ts.map