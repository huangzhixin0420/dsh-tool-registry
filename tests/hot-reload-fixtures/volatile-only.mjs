// 真实 Loader 对照夹具：模拟 0.5.0 的「全部字段 volatile、自己不监听变化」，
// 用来证明 DSH Loader 对 volatile-only 配置变化只原地更新 ref、不会 dispose/apply。
import z from "@deepseek-ai/schemastery";

export const name = "hot-reload-volatile-only-fixture";
export const Config = z.object({
  vectorSearch: z.boolean().default(false).volatile(),
  vectorPreset: z.string().default("").volatile(),
});

globalThis.__hotReloadFixture = { apply: 0, dispose: 0, paths: [], applied: [] };

export function apply(ctx, config) {
  const state = globalThis.__hotReloadFixture;
  state.apply += 1;
  state.applied.push(Boolean(config.vectorSearch?.get?.() ?? config.vectorSearch));
  ctx.effect(() => () => { state.dispose += 1; }, "hot-reload-fixture cleanup");
  ctx.on("loader/volatile-update", (paths) => {
    state.paths.push(paths);
  });
}
