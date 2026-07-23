import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const USER_SETTINGS_PATH = path.join(os.homedir(), ".pi", "agent", "pam-settings.json");
export const BUNDLED_SETTINGS_PATH = fileURLToPath(new URL("./settings.json", import.meta.url));

export const MODE_NAMES = ["low", "medium", "high", "ultra"] as const;
export const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const PAM_HELP_TEXT = [
	"Pam is a low/medium/high/ultra capability dial; each tier pairs an agent model with an oracle model.",
	"",
	"Commands:",
	"  /pam - open the dial",
	"  /pam <mode|letter> - select low/medium/high/ultra with l/m/h/u",
	"  /pam settings - edit tier models",
	"  /pam show - print the effective configuration",
	"  /pam save - persist the current configuration",
	"  /pam reset - discard --modes overrides and delete the user settings file",
	"  /pam off - disable Pam without changing the current model",
	"  /pam help - show this help",
	"",
	"Keyboard:",
	"  Ctrl+S opens the dial; busy changes queue until the turn finishes (pam:current→next)",
	"",
	"CLI:",
	"  pi --mode <mode|letter|off>",
	"  --pam is an alias of --mode",
	"  --modes '<json>' applies ephemeral overrides; /pam save persists them",
	"",
	"Model syntax:",
	"  aliases: sol, luna, fable (alex -> subscription -> openrouter chains)",
	"  @thinking: fable@max (minimal|low|medium|high|xhigh|max)",
	"  [agent, oracle] arrays per tier; use l/m/h/u as keys",
	"  exact refs: openai-codex:gpt-5.6-sol; legacy alex/... is accepted",
	"  {templates} and custom aliases use top-level strings or chain arrays",
	"  example: pi --mode u --modes='{\"u\":[\"fable@max\",\"sol\"]}'",
	"",
	"Defaults and settings:",
	"  Show: /pam show; checkout: pi -e ./ -p \"/pam show\"; installed: pi -p \"/pam show\"",
	"  User settings: ~/.pi/agent/pam-settings.json",
	"  Precedence: --modes > user file > bundled defaults",
	"  /pam save persists the current configuration",
	"",
	"Full docs: github.com/madhavajay/pam",
].join("\n");

export type ModeName = (typeof MODE_NAMES)[number];
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type ModeColor = "thinkingLow" | "thinkingMedium" | "thinkingHigh" | "thinkingMax";
export type ModeRole = "agent" | "oracle";
export type ModelRef = { provider: string; id: string };
export type ModelChoice = {
	refs: readonly ModelRef[];
	display: string;
	thinking: ThinkingLevel;
};
export type PamMode = {
	name: ModeName;
	color: ModeColor;
	agent: ModelChoice;
	oracle: ModelChoice;
	description: string;
	instructions: string;
};
export type ChoiceSettings = {
	model?: unknown;
	fallbacks?: unknown;
	thinking?: unknown;
};
export type SettingsLoadResult = {
	modes: Record<ModeName, PamMode>;
	warnings: string[];
	sourcePath?: string;
};
export type SettingsPaths = {
	userSettingsPath?: string;
	bundledSettingsPath?: string;
};
export type ResolvedSettingsPaths = {
	userSettingsPath: string;
	bundledSettingsPath: string;
};
export type ModelAlias = {
	refs: readonly ModelRef[];
	thinking?: ThinkingLevel;
};
export type ModelAliases = Readonly<Record<string, ModelAlias>>;
export type PendingTransition = {
	pending?: ModeName;
	status: "queued" | "cancelled" | "cleared";
};
export const BUILTIN_ALIASES = {
	sol: [
		{ provider: "alex", id: "alex/gpt-5.6-sol" },
		{ provider: "openai-codex", id: "gpt-5.6-sol" },
		{ provider: "openrouter", id: "openai/gpt-5.6-sol" },
	],
	luna: [
		{ provider: "alex", id: "alex/gpt-5.6-luna" },
		{ provider: "openai-codex", id: "gpt-5.6-luna" },
		{ provider: "openrouter", id: "openai/gpt-5.6-luna" },
	],
	fable: [
		{ provider: "alex", id: "alex/claude-fable-5" },
		{ provider: "anthropic", id: "claude-fable-5" },
		{ provider: "openrouter", id: "anthropic/claude-fable-5" },
	],
} as const satisfies Record<string, readonly ModelRef[]>;
export const DEFAULT_MODES: Record<ModeName, PamMode> = {
	low: {
		name: "low",
		color: "thinkingLow",
		agent: {
			refs: BUILTIN_ALIASES.luna,
			display: "GPT-5.6 Luna",
			thinking: "medium",
		},
		oracle: {
			refs: BUILTIN_ALIASES.sol,
			display: "GPT-5.6 Sol",
			thinking: "high",
		},
		description: "Fast, low-cost mode for small, well-defined tasks",
		instructions: [
			"Pam mode: low.",
			"The task should already be well-defined. Work directly and keep exploration proportional.",
			"Prefer a small, focused implementation and targeted verification. Ask only when a missing decision materially changes the result.",
		].join(" "),
	},
	medium: {
		name: "medium",
		color: "thinkingMedium",
		agent: {
			refs: BUILTIN_ALIASES.sol,
			display: "GPT-5.6 Sol",
			thinking: "medium",
		},
		oracle: {
			refs: BUILTIN_ALIASES.sol,
			display: "GPT-5.6 Sol",
			thinking: "high",
		},
		description: "The balanced default for messy, multi-part work",
		instructions: [
			"Pam mode: medium.",
			"Resolve ordinary ambiguity, inspect enough context to catch unstated steps, and keep the work easy to steer.",
			"Deliver a complete result with verification appropriate to the risk.",
		].join(" "),
	},
	high: {
		name: "high",
		color: "thinkingHigh",
		agent: {
			refs: BUILTIN_ALIASES.sol,
			display: "GPT-5.6 Sol",
			thinking: "xhigh",
		},
		oracle: {
			refs: BUILTIN_ALIASES.fable,
			display: "Claude Fable 5",
			thinking: "high",
		},
		description: "High capability for difficult work where subtle misses are expensive",
		instructions: [
			"Pam mode: high.",
			"Treat subtle misses as expensive. Trace cross-cutting behavior, concurrency, compatibility, and edge cases before committing to a change.",
			"Use the Pam oracle for an independent review when a consequential choice or non-obvious failure mode merits it.",
		].join(" "),
	},
	ultra: {
		name: "ultra",
		color: "thinkingMax",
		agent: {
			refs: BUILTIN_ALIASES.fable,
			display: "Claude Fable 5",
			thinking: "high",
		},
		oracle: {
			refs: BUILTIN_ALIASES.sol,
			display: "GPT-5.6 Sol",
			thinking: "high",
		},
		description: "The most capable mode for hard, open-ended tasks",
		instructions: [
			"Pam mode: ultra.",
			"The outcome may be clear while the path is not. Discover the system deeply, make architecture and migration decisions explicitly, and carry multi-file work through verification.",
			"Use the Pam oracle as a genuine second opinion on important plans, assumptions, and the final result.",
		].join(" "),
	},
};

export function resolveSettingsPaths(paths: SettingsPaths = {}): ResolvedSettingsPaths {
	return {
		userSettingsPath: paths.userSettingsPath ?? USER_SETTINGS_PATH,
		bundledSettingsPath: paths.bundledSettingsPath ?? BUNDLED_SETTINGS_PATH,
	};
}

export function loadModeSettings(paths: SettingsPaths = {}): SettingsLoadResult {
	const resolved = resolveSettingsPaths(paths);
	const modes = cloneModes(DEFAULT_MODES);
	const warnings: string[] = [];
	const sourcePath = existsSync(resolved.userSettingsPath)
		? resolved.userSettingsPath
		: existsSync(resolved.bundledSettingsPath)
			? resolved.bundledSettingsPath
			: undefined;
	if (!sourcePath) {
		return {
			modes,
			warnings: [`Could not read ${resolved.userSettingsPath}; using Pam defaults: file does not exist`],
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(sourcePath, "utf8"));
	} catch (error) {
		return {
			modes,
			warnings: [
				`Could not read ${resolved.userSettingsPath}; using Pam defaults: ${errorText(error)}`,
			],
		};
	}

	if (!isRecord(parsed)) {
		return {
			modes,
			warnings: [`${resolved.userSettingsPath} must contain a JSON object; using Pam defaults`],
		};
	}
	mergeModeSettings(modes, parsed, warnings);

	return { modes, warnings, sourcePath };
}

export function applyModeOverrides(
	modes: Record<ModeName, PamMode>,
	parsed: unknown,
	warnings: string[],
): void {
	if (!isRecord(parsed)) {
		warnings.push("Pam mode overrides must contain a JSON object; ignoring them");
		return;
	}
	mergeModeSettings(modes, parsed, warnings);
}

function mergeModeSettings(
	modes: Record<ModeName, PamMode>,
	parsed: Record<string, unknown>,
	warnings: string[],
): void {
	const templates = extractTemplates(parsed);
	const aliases = extractAliases(parsed, templates, warnings);
	for (const [key, modeSettings] of Object.entries(parsed)) {
		const modeName = normalizeModeName(key);
		if (!modeName) {
			if (typeof modeSettings !== "string" && !Array.isArray(modeSettings)) {
				warnings.push(`unknown key '${key}'; ignoring it`);
			}
			continue;
		}
		if (Array.isArray(modeSettings)) {
			applyModeShorthand(modes[modeName], modeSettings, modeName, templates, aliases, warnings);
			continue;
		}
		if (!isRecord(modeSettings)) {
			warnings.push(`${modeName} must be an object; using its defaults`);
			continue;
		}
		for (const role of ["agent", "oracle"] as const) {
			const choiceSettings = modeSettings[role];
			if (choiceSettings === undefined) continue;
			if (!isRecord(choiceSettings)) {
				warnings.push(`${modeName}.${role} must be an object; using its default`);
				continue;
			}
			const label = `${modeName}.${role}`;
			applyChoiceSettings(
				modes[modeName][role],
				substituteChoiceSettings(choiceSettings, label, templates, warnings),
				label,
				warnings,
				aliases,
			);
		}
	}
}

function applyModeShorthand(
	mode: PamMode,
	values: unknown[],
	modeName: ModeName,
	templates: Readonly<Record<string, string>>,
	aliases: ModelAliases,
	warnings: string[],
): void {
	if (values.length > 2) warnings.push("extra entries ignored");
	for (const [index, role] of (["agent", "oracle"] as const).entries()) {
		if (index >= values.length) break;
		const value = values[index];
		const label = `${modeName}.${role}`;
		if (typeof value !== "string") {
			warnings.push(`${label} must be a model string; using its default`);
			continue;
		}
		const substituted = substituteModelString(value, label, templates, warnings);
		if (substituted === undefined) continue;
		const resolved = resolveModelSpec(substituted, aliases, true);
		if (!resolved) {
			warnings.push(`${label} must be a valid "provider:model" string; using its default`);
			continue;
		}
		const choice = mode[role];
		choice.refs = resolved.refs.map((ref) => ({ ...ref }));
		choice.display = modelDisplay(choice.refs[0].id);
		if (resolved.thinking) choice.thinking = resolved.thinking;
	}
}

function substituteChoiceSettings(
	settings: Record<string, unknown>,
	label: string,
	templates: Readonly<Record<string, string>>,
	warnings: string[],
): ChoiceSettings {
	const substituted: ChoiceSettings = { ...settings };
	if (typeof settings.model === "string") {
		const model = substituteModelString(settings.model, `${label}.model`, templates, warnings);
		if (model === undefined) {
			delete substituted.model;
		} else {
			substituted.model = model;
		}
	}
	if (Array.isArray(settings.fallbacks)) {
		substituted.fallbacks = settings.fallbacks.flatMap((value, index) => {
			if (typeof value !== "string") return [value];
			const fallback = substituteModelString(
				value,
				`${label}.fallbacks[${index}]`,
				templates,
				warnings,
			);
			return fallback === undefined ? [] : [fallback];
		});
	}
	return substituted;
}

function substituteModelString(
	value: string,
	label: string,
	templates: Readonly<Record<string, string>>,
	warnings: string[],
): string | undefined {
	const substituted = replaceTemplates(value, templates);
	const unknown = findUnknownTemplate(substituted);
	if (unknown) {
		warnings.push(`${label}: unknown template variable '${unknown}'`);
		return undefined;
	}
	return substituted;
}

function extractAliases(
	parsed: Record<string, unknown>,
	templates: Readonly<Record<string, string>>,
	warnings: string[],
): Record<string, ModelAlias> {
	const aliasNames = new Set(
		Object.entries(parsed)
			.filter(
				([key, value]) =>
					normalizeModeName(key) === undefined &&
					(typeof value === "string" || Array.isArray(value)),
			)
			.map(([key]) => key),
	);
	const aliases: Record<string, ModelAlias> = {};
	for (const [name, value] of Object.entries(parsed)) {
		if (normalizeModeName(name) || (!Array.isArray(value) && typeof value !== "string")) continue;
		const values = Array.isArray(value) ? value : [value];
		const refs: ModelRef[] = [];
		let thinking: ThinkingLevel | undefined;
		for (let index = 0; index < values.length; index++) {
			const item = values[index];
			if (typeof item !== "string") {
				if (Array.isArray(value)) {
					warnings.push(`alias '${name}'[${index}] must be a model string; ignoring it`);
				}
				continue;
			}
			const substituted = Array.isArray(value)
				? substituteModelString(item, `alias '${name}'[${index}]`, templates, warnings)
				: substituteTemplates(item, templates);
			if (substituted === undefined) continue;
			const parsedChoice = splitThinkingSuffix(substituted);
			if (index > 0 && parsedChoice.thinking) {
				warnings.push(`alias '${name}'[${index}] thinking suffix ignored`);
			}
			const referencedAlias = findAliasReference(parsedChoice.model, aliasNames);
			if (referencedAlias) {
				warnings.push(`alias '${name}' may not reference alias '${referencedAlias}'`);
				continue;
			}
			const ref = parseModelRef(parsedChoice.model);
			if (!ref) {
				if (Array.isArray(value)) {
					warnings.push(
						`alias '${name}'[${index}] must be a valid "provider:model" string; ignoring it`,
					);
				}
				continue;
			}
			if (index === 0) {
				thinking = parsedChoice.thinking;
			}
			if (!refs.some((candidate) => sameRef(candidate, ref))) refs.push(ref);
		}
		if (refs.length > 0) aliases[name] = { refs, ...(thinking ? { thinking } : {}) };
	}
	return aliases;
}

function findAliasReference(name: string, aliasNames: ReadonlySet<string>): string | undefined {
	return aliasNames.has(name) || getBuiltinAlias(name) ? name : undefined;
}

export function saveModeSettings(
	modes: Record<ModeName, PamMode>,
	paths: SettingsPaths = {},
): void {
	const { userSettingsPath } = resolveSettingsPaths(paths);
	mkdirSync(path.dirname(userSettingsPath), { recursive: true });
	writeFileSync(userSettingsPath, `${JSON.stringify(effectiveModeSettings(modes), null, 2)}\n`, "utf8");
}

export function applyChoiceSettings(
	choice: ModelChoice,
	settings: ChoiceSettings,
	label: string,
	warnings: string[],
	aliases: ModelAliases = {},
): void {
	let refs = [...choice.refs];
	let resolvedThinking: ThinkingLevel | undefined;
	if (settings.model !== undefined) {
		const model =
			typeof settings.model === "string"
				? resolveModelSpec(settings.model, aliases, false)
				: undefined;
		if (model) {
			refs = model.refs.map((ref) => ({ ...ref }));
			resolvedThinking = model.thinking;
		} else {
			warnings.push(
				`${label}.model must be a "provider:model" string (e.g. "openai-codex:gpt-5.6-sol"); using its default`,
			);
		}
	}
	if (settings.fallbacks !== undefined) {
		if (!Array.isArray(settings.fallbacks)) {
			warnings.push(`${label}.fallbacks must be an array; ignoring it`);
		} else {
			const fallbacks: ModelRef[] = [];
			let invalidFallback = false;
			for (const value of settings.fallbacks) {
				const fallback =
					typeof value === "string" ? resolveModelSpec(value, aliases, false) : undefined;
				if (!fallback) {
					invalidFallback = true;
					continue;
				}
				fallbacks.push(...fallback.refs.map((ref) => ({ ...ref })));
			}
			if (invalidFallback) {
				warnings.push(
					`${label}.fallbacks contains invalid entries; only "provider:model" strings were kept`,
				);
			}
			refs.push(...fallbacks);
		}
	}
	choice.refs = refs.filter(
		(ref, index) => refs.findIndex((candidate) => sameRef(candidate, ref)) === index,
	);
	choice.display = modelDisplay(choice.refs[0].id);
	if (resolvedThinking) choice.thinking = resolvedThinking;

	if (settings.thinking !== undefined) {
		if (isThinkingLevel(settings.thinking)) {
			choice.thinking = settings.thinking;
		} else {
			warnings.push(`${label}.thinking must be one of ${THINKING_LEVELS.join(", ")}; using its default`);
		}
	}
}

export function cloneModes(source: Record<ModeName, PamMode>): Record<ModeName, PamMode> {
	const clone = (mode: PamMode): PamMode => ({
		...mode,
		agent: { ...mode.agent, refs: mode.agent.refs.map((ref) => ({ ...ref })) },
		oracle: { ...mode.oracle, refs: mode.oracle.refs.map((ref) => ({ ...ref })) },
	});
	return {
		low: clone(source.low),
		medium: clone(source.medium),
		high: clone(source.high),
		ultra: clone(source.ultra),
	};
}

export function choiceToSettings(choice: ModelChoice): Record<string, unknown> {
	return {
		model: formatModelRef(choice.refs[0]),
		...(choice.refs.length > 1
			? { fallbacks: choice.refs.slice(1).map(formatModelRef) }
			: {}),
		thinking: choice.thinking,
	};
}

export function effectiveModeSettings(
	modes: Record<ModeName, PamMode>,
	activeMode?: ModeName,
): Record<string, unknown> {
	return Object.fromEntries(
		MODE_NAMES.map((name) => [
			name,
			{
				agent: choiceToSettings(modes[name].agent),
				oracle: choiceToSettings(modes[name].oracle),
				...(name === activeMode ? { active: true } : {}),
			},
		]),
	);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseModelRef(value: unknown): ModelRef | undefined {
	if (typeof value !== "string" || value.length === 0) return undefined;
	const colon = value.indexOf(":");
	if (colon >= 0) {
		const provider = value.slice(0, colon);
		const id = value.slice(colon + 1);
		return provider && id ? { provider, id } : undefined;
	}
	return value.startsWith("alex/") && value.length > "alex/".length
		? { provider: "alex", id: value }
		: undefined;
}

export function parseChoiceShorthand(
	value: string,
): { ref: ModelRef; thinking?: ThinkingLevel } | undefined {
	const parsed = splitThinkingSuffix(value);
	const ref = parseModelRef(parsed.model);
	return ref ? { ref, ...(parsed.thinking ? { thinking: parsed.thinking } : {}) } : undefined;
}

function resolveModelSpec(
	value: string,
	aliases: ModelAliases,
	allowExplicitThinking: boolean,
): ModelAlias | undefined {
	const exactAlias = getUserAlias(aliases, value) ?? getBuiltinAlias(value);
	if (exactAlias) return exactAlias;
	const parsed = splitThinkingSuffix(value);
	if (parsed.thinking) {
		const suffixedAlias = getUserAlias(aliases, parsed.model) ?? getBuiltinAlias(parsed.model);
		if (suffixedAlias) return { refs: suffixedAlias.refs, thinking: parsed.thinking };
	}
	const ref = parseModelRef(allowExplicitThinking ? parsed.model : value);
	return ref
		? { refs: [ref], ...(allowExplicitThinking && parsed.thinking ? { thinking: parsed.thinking } : {}) }
		: undefined;
}

function splitThinkingSuffix(value: string): { model: string; thinking?: ThinkingLevel } {
	const at = value.lastIndexOf("@");
	const suffix = at >= 0 ? value.slice(at + 1) : undefined;
	const thinking = isThinkingLevel(suffix) ? suffix : undefined;
	return {
		model: thinking ? value.slice(0, at) : value,
		...(thinking ? { thinking } : {}),
	};
}

function getUserAlias(aliases: ModelAliases, name: string): ModelAlias | undefined {
	return Object.hasOwn(aliases, name) ? aliases[name] : undefined;
}

function getBuiltinAlias(name: string): ModelAlias | undefined {
	return Object.hasOwn(BUILTIN_ALIASES, name)
		? { refs: BUILTIN_ALIASES[name as keyof typeof BUILTIN_ALIASES] }
		: undefined;
}

export function extractTemplates(parsed: Record<string, unknown>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(parsed).filter(
			(entry): entry is [string, string] =>
				normalizeModeName(entry[0]) === undefined && typeof entry[1] === "string",
		),
	);
}

export function substituteTemplates(
	value: string,
	templates: Readonly<Record<string, string>>,
): string | undefined {
	const substituted = replaceTemplates(value, templates);
	return findUnknownTemplate(substituted) ? undefined : substituted;
}

function replaceTemplates(
	value: string,
	templates: Readonly<Record<string, string>>,
): string {
	return value.replace(/\{([A-Za-z0-9_-]+)\}/g, (match, name: string) =>
		Object.hasOwn(templates, name) ? templates[name] : match,
	);
}

function findUnknownTemplate(value: string): string | undefined {
	return value.match(/\{[A-Za-z0-9_-]+\}/)?.[0];
}

export function formatModelRef(ref: ModelRef): string {
	return `${ref.provider}:${ref.id}`;
}

export function sameRef(a: ModelRef, b: ModelRef): boolean {
	return a.provider === b.provider && a.id === b.id;
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export function modelDisplay(id: string): string {
	const bare = id.split("/").at(-1) ?? id;
	const knownNames: Record<string, string> = {
		"glm-5.2": "GLM-5.2",
		"gpt-5.6-sol": "GPT-5.6 Sol",
		"gpt-5.6-terra": "GPT-5.6 Terra",
		"gpt-5.6-luna": "GPT-5.6 Luna",
		"gpt-5.5": "GPT-5.5",
		"gpt-5.5-codex": "GPT-5.5 Codex",
		"claude-fable-5": "Claude Fable 5",
		"claude-opus-4-8": "Claude Opus 4.8",
		"claude-sonnet-5": "Claude Sonnet 5",
		"gemini-2.5-flash": "Gemini 2.5 Flash",
		"grok-code-fast-1": "Grok Code Fast 1",
	};
	if (knownNames[bare]) return knownNames[bare];
	return bare
		.split("-")
		.map((part) => {
			if (["gpt", "glm", "ai"].includes(part.toLowerCase())) return part.toUpperCase();
			return part ? `${part[0].toUpperCase()}${part.slice(1)}` : part;
		})
		.join(" ");
}

export function inferMode(
	modes: Record<ModeName, PamMode>,
	model: ModelRef | undefined,
	thinking: string,
): ModeName | undefined {
	if (!model) return undefined;
	return MODE_NAMES.find((name) => {
		const mode = modes[name];
		return mode.agent.refs.some((ref) => sameRef(ref, model)) && mode.agent.thinking === thinking;
	});
}

export function isModeName(value: string): value is ModeName {
	return (MODE_NAMES as readonly string[]).includes(value);
}

export function normalizeModeName(value: string): ModeName | undefined {
	const normalized = value.trim().toLowerCase();
	if (isModeName(normalized)) return normalized;
	if (normalized === "l") return "low";
	if (normalized === "m") return "medium";
	if (normalized === "h") return "high";
	if (normalized === "u") return "ultra";
	return undefined;
}

export function resolvePendingTransition(
	active: ModeName | undefined,
	_pending: ModeName | undefined,
	picked: ModeName | undefined,
): PendingTransition {
	if (!picked) return { status: "cleared" };
	if (picked === active) return { status: "cancelled" };
	return { pending: picked, status: "queued" };
}

export function positiveMod(value: number, divisor: number): number {
	return ((value % divisor) + divisor) % divisor;
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
