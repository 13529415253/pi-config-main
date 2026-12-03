/**
 * gcf-router —— gcf-ask-coding-plan 三档模型路由扩展（作者：fang）
 *
 * 注册虚拟模型 `gcf-router/auto`，按任务档位自动派发物理模型，降低 token 开支：
 *
 *   高 = kimi-k3.1-pro    规划任务 / 读取需求 / UI 设计图识别还原 / 新任务首轮
 *   中 = kimi-k2.8-preview 写代码（回合内出现首个成功 edit/write 之后）
 *   低 = glm-5.3-flash    代码扫描 / 扫描类提问 / 测试与构建结果分析 / compaction 摘要
 *
 * 自动挡（gcf-router/auto，默认选中即自动）：
 *   - 新用户回合：含图片 → 高；扫描类提问（SCAN_RE）→ 低；短追问粘档（STEER_STICKY）；其余 → 高
 *   - 回合内：最后一次成功的 bash 测试/构建晚于最后一次成功改码 → 低（分析测试结果）；改码 → 中；否则粘住当前档
 *   - direct（compaction 等请求外调用）→ 低；retry 粘住原档保 prompt cache
 *
 * 手动挡（gcf-router/pin）：/thinking low|medium|high 直接钉住 低|中|高档。
 * 注意：models.json 里的模型未声明思考支持时物理思考等级会被钳制为 off，档位选择不受影响。
 *
 * 改模型映射/阈值/关键词只需调整下面 TIERS 与各常量。
 */

import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest, ThinkingLevel } from "@earendil-works/pi-coding-agent";

const PROVIDER = "gcf-ask-coding-plan";

/** 三档物理模型映射与各自的物理思考等级 */
const TIERS = {
	high: { id: "kimi-k3.1-pro", thinking: "high" }, // 备选：glm-5.4
	mid: { id: "kimi-k2.8-preview", thinking: "medium" }, // 备选：glm-5.3
	low: { id: "glm-5.3-flash", thinking: "off" }, // 备选：deepseek-v4.1-flash
} as const;

type Tier = keyof typeof TIERS;

/** 手动挡开关与短追问粘档 */
const STEER_STICKY = true;
const STEER_MAX_CHARS = 60;

/** 扫描类提问 → 低档（reason=user 时命中） */
const SCAN_RE = /(扫描|审查|走查|code review|review|检查|lint|找出?(问题|风险|bug)|有什么问题|看看有什么问题)/i;
/** 计划类提问 → 不粘档、走高档（含图片请求已单独强制走高） */
const PLAN_RE = /(计划|规划|方案|设计|需求|实现|开发|重构|新功能|排查|修复|还原|截图|设计图)/;
/** 测试/构建/静态检查命令 → 其结果分析走高之后降为低档 */
const TEST_RE = /(vitest|jest|playwright|cypress|pytest|unittest|\btest\b|tests\/|npm run (test|lint|build)|pnpm (test|lint|build)|yarn (test|lint)|tsc|vue-tsc|eslint|stylelint|--watch)/i;

interface GcfState {
	/** 当前会话分支所在档位 */
	tier: Tier;
}

type GcfRequest = ModelRouteRequest<GcfState>;

function tierOfId(id: string | undefined): Tier | undefined {
	return (Object.keys(TIERS) as Tier[]).find((tier) => TIERS[tier].id === id);
}

/** 最后一轮用户消息的文本 */
function lastUserText(messages: readonly Message[]): string {
	const msg = messages[messages.findLastIndex((m) => m.role === "user")];
	if (!msg) return "";
	if (typeof msg.content === "string") return msg.content;
	return (msg.content as Array<{ type: string; text?: string }>)
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("\n");
}

/** 最后一轮用户消息是否携带图片（UI 设计图识别走高） */
function lastUserHasImage(messages: readonly Message[]): boolean {
	const msg = messages[messages.findLastIndex((m) => m.role === "user")];
	if (!msg || typeof msg.content === "string") return false;
	return (msg.content as Array<{ type: string }>).some((b) => b.type === "image");
}

/**
 * 扫描最近一轮用户消息之后的工具结果：
 * - lastEdit：最后一次成功 edit/write 的下标
 * - lastTest：最后一次成功 bash 且命令命中 TEST_RE 的下标
 */
function analyzeTurn(messages: readonly Message[]): { lastEdit: number; lastTest: number } {
	const lastUserIdx = messages.findLastIndex((m) => m.role === "user");
	const since = messages.slice(lastUserIdx + 1);
	const commands = new Map<string, string>();
	let lastEdit = -1;
	let lastTest = -1;
	since.forEach((m, i) => {
		if (m.role === "assistant" && Array.isArray(m.content)) {
			for (const b of m.content as Array<{ type: string; id?: string; name?: string; arguments?: Record<string, unknown> }>) {
				if (b.type === "toolCall" && b.name === "bash" && b.id) {
					commands.set(b.id, String(b.arguments?.command ?? ""));
				}
			}
		} else if (m.role === "toolResult" && !m.isError) {
			if (m.toolName === "edit" || m.toolName === "write") {
				lastEdit = i;
			} else if (m.toolName === "bash" && TEST_RE.test(commands.get((m as { toolCallId?: string }).toolCallId ?? "") ?? "")) {
				lastTest = i;
			}
		}
	});
	return { lastEdit, lastTest };
}

/** 自动挡档位决策 */
function autoTier(request: GcfRequest): Tier {
	// compaction 摘要等请求外调用 → 低档
	if (request.reason === "direct") return "low";

	if (request.reason === "user") {
		// 1. 含图片（UI 设计图）→ 强制高档识别还原
		if (lastUserHasImage(request.messages)) return "high";
		const text = lastUserText(request.messages);
		// 2. 短追问粘档：继续用当前物理模型，保住 prompt cache（中/低档生效）
		if (
			STEER_STICKY &&
			request.state &&
			(request.state.tier === "mid" || request.state.tier === "low") &&
			text.length <= STEER_MAX_CHARS &&
			!PLAN_RE.test(text)
		) {
			return request.state.tier;
		}
		// 3. 扫描类提问 → 低档
		if (SCAN_RE.test(text)) return "low";
		// 4. 其余新任务 → 高档（规划/读需求）
		return "high";
	}

	// continuation / retry：按回合内工具结果判定
	const { lastEdit, lastTest } = analyzeTurn(request.messages);
	// 测试/构建结果分析（晚于最后一次改码）→ 低档
	if (lastTest > lastEdit) return "low";
	// 改码之后 → 中档写代码
	if (lastEdit >= 0) return "mid";
	// 无工具动作：粘住当前档（读需求/翻代码停留在高档）
	if (request.state) return request.state.tier;
	// retry：沿用失败请求的档位
	const prevId = request.previous?.model.id ?? request.failed?.model.id;
	if (prevId && prevId.includes("-")) return tierOfId(prevId) ?? "high";
	return "high";
}

export default function (pi: ExtensionAPI) {
	/** 自动挡：思考等级固定 off，档位完全由状态机决定 */
	pi.registerVirtualModel<GcfState>({
		provider: "gcf-router",
		id: "auto",
		name: "GCF 三档路由（自动）",
		thinkingLevels: ["off"],
		route(request, ctx): ModelRoute<GcfState> {
			const tier = autoTier(request);
			return routeTier(request, ctx, tier, TIERS[tier].thinking);
		},
	});

	/** 手动挡：思考等级即档位钉住（low/medium/high → 低/中/高） */
	pi.registerVirtualModel<GcfState>({
		provider: "gcf-router",
		id: "pin",
		name: "GCF 档位钉住（手动）",
		thinkingLevels: ["low", "medium", "high"],
		route(request, ctx): ModelRoute<GcfState> {
			const lvl = request.thinkingLevel;
			const tier: Tier = lvl === "low" ? "low" : lvl === "medium" ? "mid" : "high";
			return routeTier(request, ctx, tier, lvl);
		},
	});
}

/** 统一派发：查物理模型、更新档位状态 */
function routeTier(request: GcfRequest, ctx: ExtensionContext, tier: Tier, thinking: ThinkingLevel): ModelRoute<GcfState> {
	const model = ctx.modelRegistry.find(PROVIDER, TIERS[tier].id);
	if (!model) throw new Error(`gcf-router: 模型 ${PROVIDER}/${TIERS[tier].id} 不在目录中，请检查 models.json`);
	const state: GcfState | undefined = tier === request.state?.tier ? request.state : { tier };
	return { model, thinkingLevel: thinking, state };
}
