import { describe, expect, it } from "vitest";
import { runCardSmoke } from "./helpers/feishu-card-smoke.js";

const enabled = process.env.INTEGRATION === "1" && process.env.CARD_ACTIONS === "1";

describe.skipIf(!enabled)("real Feishu card-action smoke (human clicks)", () => {
  it(
    "direct export: result / tool detail / combined",
    async () => {
      const evidence = await runCardSmoke({
        name: "export",
        title: "直连导出",
        prepare: async (ctx) => {
          await ctx.runTurn("请生成导出冒烟结果");
        },
        steps: [
          {
            id: "result",
            instruct: ["点过程卡「📄 导出」→ 选择卡「📄 结果」", "预期：收到 direct-result-1.md"],
            expect: { uploads: ["direct-result-1.md"], notToasts: ["该操作已处理"] },
          },
          {
            id: "full",
            instruct: [
              "点「📄 导出」→「🔧 工具明细」",
              "预期：收到 direct-turn-1.md，且不应提示「该操作已处理」",
            ],
            expect: { uploads: ["direct-turn-1.md"], notToasts: ["该操作已处理"] },
          },
          {
            id: "combined",
            instruct: [
              "点「📄 导出」→「📦 两者合并」",
              "预期：收到 direct-export-1.md，选择卡变成「已发送结果与工具明细文件」",
            ],
            expect: {
              uploads: ["direct-export-1.md"],
              cardUpdatesContaining: ["已发送结果与工具明细文件"],
              notToasts: ["该操作已处理"],
            },
          },
        ],
      });
      const only = process.env.SMOKE_ONLY?.trim();
      const expectedUploads =
        only === "result"
          ? ["direct-result-1.md"]
          : only === "full"
            ? ["direct-turn-1.md"]
            : only === "combined"
              ? ["direct-export-1.md"]
              : ["direct-result-1.md", "direct-turn-1.md", "direct-export-1.md"];
      expect(evidence.uploads.map((upload) => upload.name)).toEqual(
        expect.arrayContaining(expectedUploads),
      );
      console.log(
        `[smoke evidence] uploads=${JSON.stringify(evidence.uploads)} toasts=${JSON.stringify(evidence.toasts)}`,
      );
    },
    20 * 60 * 1000,
  );
});
