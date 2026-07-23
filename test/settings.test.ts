import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	BUILTIN_ALIASES,
	DEFAULT_MODES,
	PAM_HELP_TEXT,
	applyModeOverrides,
	cloneModes,
	choiceToSettings,
	effectiveModeSettings,
	extractTemplates,
	formatModelRef,
	inferMode,
	isModeName,
	isThinkingLevel,
	loadModeSettings,
	modelDisplay,
	normalizeModeName,
	parseChoiceShorthand,
	parseModelRef,
	resolvePendingTransition,
	sameRef,
	saveModeSettings,
	substituteTemplates,
} from "../settings.ts";

function tempPaths() {
	const root = mkdtempSync(path.join(os.tmpdir(), "pam-settings-"));
	return {
		root,
		userSettingsPath: path.join(root, "user", "pam-settings.json"),
		bundledSettingsPath: path.join(root, "bundle", "settings.json"),
	};
}

function writeJson(filePath: string, value: unknown): void {
	writeFileSync(filePath, JSON.stringify(value), "utf8");
}

describe("PAM_HELP_TEXT", () => {
	it("stays compact and covers the primary usage surfaces", () => {
		expect(PAM_HELP_TEXT.split("\n").length).toBeLessThanOrEqual(35);
		expect(PAM_HELP_TEXT).toContain("/pam <mode|letter>");
		expect(PAM_HELP_TEXT).toContain("Ctrl+S");
		expect(PAM_HELP_TEXT).toContain("--modes '<json>'");
		expect(PAM_HELP_TEXT).toContain("fable@max");
		expect(PAM_HELP_TEXT).toContain("/pam reset - discard --modes overrides");
		expect(PAM_HELP_TEXT).toContain("--modes > user file > bundled defaults");
		expect(PAM_HELP_TEXT).not.toContain("\u001b");
	});
});

describe("resolvePendingTransition", () => {
	it("overwrites a queued mode with the latest pick", () => {
		expect(resolvePendingTransition("low", "high", "ultra")).toEqual({
			pending: "ultra",
			status: "queued",
		});
	});

	it("clears the queue when the active mode is picked", () => {
		expect(resolvePendingTransition("medium", "ultra", "medium")).toEqual({
			status: "cancelled",
		});
	});

	it("clears the queue when Pam is turned off", () => {
		expect(resolvePendingTransition("high", "ultra", undefined)).toEqual({
			status: "cleared",
		});
	});
});

describe("loadModeSettings", () => {
	it("loads a valid settings file", () => {
		const paths = tempPaths();
		paths.userSettingsPath = path.join(paths.root, "settings.json");
		writeJson(paths.userSettingsPath, {
			low: {
				agent: {
					model: "openai-codex:custom-fast-model",
					fallbacks: ["openrouter:openai/custom-fallback"],
					thinking: "low",
				},
			},
		});

		const loaded = loadModeSettings(paths);

		expect(loaded.warnings).toEqual([]);
		expect(loaded.modes.low.agent).toMatchObject({
			refs: [
				{ provider: "openai-codex", id: "custom-fast-model" },
				{ provider: "openrouter", id: "openai/custom-fallback" },
			],
			display: "Custom Fast Model",
			thinking: "low",
		});
	});

	it("loads legacy Alex model strings", () => {
		const paths = tempPaths();
		paths.userSettingsPath = path.join(paths.root, "settings.json");
		writeJson(paths.userSettingsPath, {
			medium: {
				agent: {
					model: "alex/gpt-5.6-sol",
					fallbacks: ["alex/claude-fable-5"],
				},
			},
		});

		const loaded = loadModeSettings(paths);

		expect(loaded.warnings).toEqual([]);
		expect(loaded.modes.medium.agent.refs).toEqual([
			{ provider: "alex", id: "alex/gpt-5.6-sol" },
			{ provider: "alex", id: "alex/claude-fable-5" },
		]);
	});

	it("uses built-in defaults with a warning when both files are missing", () => {
		const paths = tempPaths();
		const loaded = loadModeSettings(paths);

		expect(loaded.modes).toEqual(DEFAULT_MODES);
		expect(loaded.modes).not.toBe(DEFAULT_MODES);
		expect(loaded.warnings).toEqual([
			`Could not read ${paths.userSettingsPath}; using Pam defaults: file does not exist`,
		]);
	});

	it("rejects non-object JSON and shows the user path", () => {
		const paths = tempPaths();
		paths.userSettingsPath = path.join(paths.root, "settings.json");
		writeJson(paths.userSettingsPath, []);

		const loaded = loadModeSettings(paths);

		expect(loaded.modes).toEqual(DEFAULT_MODES);
		expect(loaded.warnings).toEqual([
			`${paths.userSettingsPath} must contain a JSON object; using Pam defaults`,
		]);
	});

	it("warns per field and preserves defaults for invalid shapes", () => {
		const paths = tempPaths();
		paths.userSettingsPath = path.join(paths.root, "settings.json");
		writeJson(paths.userSettingsPath, {
			low: "invalid mode",
			medium: { agent: "invalid role" },
			high: {
				agent: {
					model: "openai/not-alex",
					fallbacks: "invalid fallbacks",
					thinking: "extreme",
				},
			},
		});

		const loaded = loadModeSettings(paths);

		expect(loaded.modes.low).toEqual(DEFAULT_MODES.low);
		expect(loaded.modes.medium.agent).toEqual(DEFAULT_MODES.medium.agent);
		expect(loaded.modes.high.agent).toEqual(DEFAULT_MODES.high.agent);
		expect(loaded.warnings).toEqual([
			"low must be an object; using its defaults",
			"medium.agent must be an object; using its default",
			'high.agent.model must be a "provider:model" string (e.g. "openai-codex:gpt-5.6-sol"); using its default',
			"high.agent.fallbacks must be an array; ignoring it",
			"high.agent.thinking must be one of minimal, low, medium, high, xhigh, max; using its default",
		]);
	});

	it("loads mixed fallback formats and deduplicates refs", () => {
		const paths = tempPaths();
		paths.userSettingsPath = path.join(paths.root, "settings.json");
		writeJson(paths.userSettingsPath, {
			ultra: {
				agent: {
					model: "openai-codex:primary-model",
					fallbacks: [
						"openai-codex:primary-model",
						"alex/fallback-model",
						42,
						"openai/wrong-provider",
						"alex/fallback-model",
					],
				},
			},
		});

		const loaded = loadModeSettings(paths);

		expect(loaded.modes.ultra.agent.refs).toEqual([
			{ provider: "openai-codex", id: "primary-model" },
			{ provider: "alex", id: "alex/fallback-model" },
		]);
		expect(loaded.warnings).toEqual([
			'ultra.agent.fallbacks contains invalid entries; only "provider:model" strings were kept',
		]);
	});

	it("prefers user settings over bundled defaults", () => {
		const paths = tempPaths();
		paths.userSettingsPath = path.join(paths.root, "user.json");
		paths.bundledSettingsPath = path.join(paths.root, "bundled.json");
		writeJson(paths.userSettingsPath, { low: { agent: { model: "xai:grok-4.5" } } });
		writeJson(paths.bundledSettingsPath, { low: { agent: { model: "alex:alex/bundled-model" } } });

		expect(loadModeSettings(paths).modes.low.agent.refs[0]).toEqual({
			provider: "xai",
			id: "grok-4.5",
		});
	});

	it("loads bundled defaults when user settings are absent", () => {
		const paths = tempPaths();
		paths.bundledSettingsPath = path.join(paths.root, "bundled.json");
		writeJson(paths.bundledSettingsPath, {
			low: { agent: { model: "alex:alex/bundled-model" } },
		});

		const loaded = loadModeSettings(paths);

		expect(loaded.modes.low.agent.refs[0]).toEqual({
			provider: "alex",
			id: "alex/bundled-model",
		});
		expect(loaded.warnings).toEqual([]);
	});

	it("loads built-in aliases through the settings-file merge path", () => {
		const paths = tempPaths();
		paths.userSettingsPath = path.join(paths.root, "settings.json");
		writeJson(paths.userSettingsPath, { u: ["fable@max", "sol"] });

		const loaded = loadModeSettings(paths);

		expect(loaded.warnings).toEqual([]);
		expect(loaded.modes.ultra.agent).toMatchObject({
			refs: BUILTIN_ALIASES.fable,
			thinking: "max",
		});
		expect(loaded.modes.ultra.oracle.refs).toEqual(BUILTIN_ALIASES.sol);
	});
});

describe("saveModeSettings", () => {
	it("creates its parent directory and round-trips through loading", () => {
		const paths = tempPaths();
		const modes = cloneModes(DEFAULT_MODES);
		modes.medium.agent = {
			refs: [
				{ provider: "xai", id: "grok-4.5" },
				{ provider: "openrouter", id: "x-ai/grok-4.5" },
			],
			display: "Grok 4.5",
			thinking: "max",
		};

		saveModeSettings(modes, paths);

		expect(existsSync(paths.userSettingsPath)).toBe(true);
		expect(readFileSync(paths.userSettingsPath, "utf8")).toContain('"model": "xai:grok-4.5"');
		expect(loadModeSettings(paths)).toEqual({
			modes,
			warnings: [],
			sourcePath: paths.userSettingsPath,
		});
	});
});

describe("effectiveModeSettings", () => {
	it("serializes choices and marks only the active mode", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const settings = effectiveModeSettings(modes, "high") as Record<
			string,
			Record<string, unknown>
		>;

		expect(settings.high.active).toBe(true);
		expect(settings.low.active).toBeUndefined();
		expect(settings.high.agent).toEqual(choiceToSettings(modes.high.agent));
		expect(settings.high.oracle).toEqual(choiceToSettings(modes.high.oracle));

		const paths = tempPaths();
		paths.userSettingsPath = path.join(paths.root, "settings.json");
		writeJson(paths.userSettingsPath, settings);
		expect(loadModeSettings(paths).modes).toEqual(modes);
	});
});

describe("applyModeOverrides", () => {
	it("applies a partial override to one role of one mode", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const originalOracle = modes.ultra.oracle;
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{
				ultra: {
					agent: {
						model: "anthropic:claude-fable-5",
						thinking: "max",
					},
				},
			},
			warnings,
		);

		expect(warnings).toEqual([]);
		expect(modes.ultra.agent).toMatchObject({
			refs: [{ provider: "anthropic", id: "claude-fable-5" }],
			display: "Claude Fable 5",
			thinking: "max",
		});
		expect(modes.ultra.oracle).toBe(originalOracle);
	});

	it("warns for an invalid field and keeps the loaded base value", () => {
		const modes = cloneModes(DEFAULT_MODES);
		modes.high.agent = {
			refs: [{ provider: "xai", id: "grok-4.5" }],
			display: "Grok 4.5",
			thinking: "low",
		};
		const baseAgent = cloneModes(modes).high.agent;
		const warnings: string[] = [];

		applyModeOverrides(modes, { high: { agent: { model: "invalid" } } }, warnings);

		expect(modes.high.agent).toEqual(baseAgent);
		expect(warnings).toEqual([
			'high.agent.model must be a "provider:model" string (e.g. "openai-codex:gpt-5.6-sol"); using its default',
		]);
	});

	it("does not mutate DEFAULT_MODES", () => {
		const defaultsBefore = cloneModes(DEFAULT_MODES);
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{ low: { oracle: { model: "xai:grok-4.5", thinking: "max" } } },
			warnings,
		);

		expect(warnings).toEqual([]);
		expect(DEFAULT_MODES).toEqual(defaultsBefore);
		expect(modes).not.toEqual(DEFAULT_MODES);
	});

	it("applies two- and one-element shorthand with single-letter mode keys", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const highOracle = modes.high.oracle;
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{
				u: ["alex:alex/claude-fable-5@max", "alex:alex/gpt-5.6-sol"],
				h: ["openai-codex:gpt-5.6-sol@xhigh"],
			},
			warnings,
		);

		expect(warnings).toEqual([]);
		expect(modes.ultra.agent).toMatchObject({
			refs: [{ provider: "alex", id: "alex/claude-fable-5" }],
			thinking: "max",
		});
		expect(modes.ultra.oracle).toMatchObject({
			refs: [{ provider: "alex", id: "alex/gpt-5.6-sol" }],
			thinking: DEFAULT_MODES.ultra.oracle.thinking,
		});
		expect(modes.high.agent).toMatchObject({
			refs: [{ provider: "openai-codex", id: "gpt-5.6-sol" }],
			thinking: "xhigh",
		});
		expect(modes.high.oracle).toBe(highOracle);
	});

	it("warns and ignores entries beyond the agent and oracle", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{ l: ["xai:grok-4.5", "anthropic:claude-fable-5", "openai:ignored"] },
			warnings,
		);

		expect(warnings).toEqual(["extra entries ignored"]);
		expect(modes.low.agent.refs).toEqual([{ provider: "xai", id: "grok-4.5" }]);
		expect(modes.low.oracle.refs).toEqual([{ provider: "anthropic", id: "claude-fable-5" }]);
	});

	it("keeps a field at its base value when a template variable is unknown", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const baseAgent = cloneModes(modes).low.agent;
		const warnings: string[] = [];

		applyModeOverrides(modes, { l: ["{missing}-luna"] }, warnings);

		expect(modes.low.agent).toEqual(baseAgent);
		expect(warnings).toEqual(["low.agent: unknown template variable '{missing}'"]);
	});

	it("uses a template-carried thinking suffix in shorthand", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{ fast: "alex:alex/glm-5.2@low", l: ["{fast}"] },
			warnings,
		);

		expect(warnings).toEqual([]);
		expect(modes.low.agent).toMatchObject({
			refs: [{ provider: "alex", id: "alex/glm-5.2" }],
			thinking: "low",
		});
	});

	it("substitutes templates in object-form model and fallback fields", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{
				sol: "gpt-5.6-sol",
				medium: {
					agent: {
						model: "openai-codex:{sol}",
						fallbacks: ["openrouter:openai/{sol}"],
					},
				},
			},
			warnings,
		);

		expect(warnings).toEqual([]);
		expect(modes.medium.agent.refs).toEqual([
			{ provider: "openai-codex", id: "gpt-5.6-sol" },
			{ provider: "openrouter", id: "openai/gpt-5.6-sol" },
		]);
	});

	it("warns for non-string unknown top-level keys", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(modes, { metadata: { owner: "Pam" } }, warnings);

		expect(warnings).toEqual(["unknown key 'metadata'; ignoring it"]);
		expect(modes).toEqual(DEFAULT_MODES);
	});

	it("expands templates across the complete terse modes example", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{
				gpt: "alex:alex/gpt-5.6",
				l: ["{gpt}-luna", "{gpt}-sol"],
				m: ["{gpt}-sol", "{gpt}-sol"],
				h: ["{gpt}-sol@xhigh", "alex:alex/claude-fable-5"],
				u: ["alex:alex/claude-fable-5", "{gpt}-sol"],
			},
			warnings,
		);

		expect(warnings).toEqual([]);
		expect(modes.low.agent.refs).toEqual([{ provider: "alex", id: "alex/gpt-5.6-luna" }]);
		expect(modes.low.oracle.refs).toEqual([{ provider: "alex", id: "alex/gpt-5.6-sol" }]);
		expect(modes.medium.agent.refs).toEqual([{ provider: "alex", id: "alex/gpt-5.6-sol" }]);
		expect(modes.medium.oracle.refs).toEqual([{ provider: "alex", id: "alex/gpt-5.6-sol" }]);
		expect(modes.high.agent).toMatchObject({
			refs: [{ provider: "alex", id: "alex/gpt-5.6-sol" }],
			thinking: "xhigh",
		});
		expect(modes.high.oracle.refs).toEqual([
			{ provider: "alex", id: "alex/claude-fable-5" },
		]);
		expect(modes.ultra.agent.refs).toEqual([
			{ provider: "alex", id: "alex/claude-fable-5" },
		]);
		expect(modes.ultra.oracle.refs).toEqual([{ provider: "alex", id: "alex/gpt-5.6-sol" }]);
	});

	it("expands built-in aliases into their fallback chains", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{ u: ["fable@max", "sol"], h: ["sol@xhigh", "fable"] },
			warnings,
		);

		expect(warnings).toEqual([]);
		expect(modes.ultra.agent).toMatchObject({ refs: BUILTIN_ALIASES.fable, thinking: "max" });
		expect(modes.ultra.oracle).toMatchObject({
			refs: BUILTIN_ALIASES.sol,
			thinking: DEFAULT_MODES.ultra.oracle.thinking,
		});
		expect(modes.high.agent).toMatchObject({ refs: BUILTIN_ALIASES.sol, thinking: "xhigh" });
		expect(modes.high.oracle.refs).toEqual(BUILTIN_ALIASES.fable);
	});

	it("lets a user string alias shadow a built-in alias", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{ sol: "openai-codex:gpt-5.6-sol", u: ["sol", "fable"] },
			warnings,
		);

		expect(warnings).toEqual([]);
		expect(modes.ultra.agent.refs).toEqual([
			{ provider: "openai-codex", id: "gpt-5.6-sol" },
		]);
		expect(modes.ultra.oracle.refs).toEqual(BUILTIN_ALIASES.fable);
	});

	it("defines and uses a custom fallback-chain alias", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{
				fast: ["alex:alex/glm-5.2", "openrouter:z-ai/glm-5.2"],
				l: ["fast@low", "sol"],
			},
			warnings,
		);

		expect(warnings).toEqual([]);
		expect(modes.low.agent).toMatchObject({
			refs: [
				{ provider: "alex", id: "alex/glm-5.2" },
				{ provider: "openrouter", id: "z-ai/glm-5.2" },
			],
			thinking: "low",
		});
		expect(modes.low.oracle.refs).toEqual(BUILTIN_ALIASES.sol);
	});

	it("uses definition thinking unless a usage-site suffix overrides it", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{ quick: "openai-codex:gpt-5.6-sol@low", l: ["quick"], u: ["quick@max"] },
			warnings,
		);

		expect(warnings).toEqual([]);
		expect(modes.low.agent.thinking).toBe("low");
		expect(modes.ultra.agent.thinking).toBe("max");
	});

	it("warns when alias fallbacks carry thinking or reference another alias", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{
				fast: ["sol", "openrouter:z-ai/glm-5.2@max"],
				l: ["fast"],
			},
			warnings,
		);

		expect(warnings).toEqual([
			"alias 'fast' may not reference alias 'sol'",
			"alias 'fast'[1] thinking suffix ignored",
		]);
		expect(modes.low.agent.refs).toEqual([
			{ provider: "openrouter", id: "z-ai/glm-5.2" },
		]);
	});

	it("expands object-form aliases before appending and deduplicating fallbacks", () => {
		const modes = cloneModes(DEFAULT_MODES);
		const warnings: string[] = [];

		applyModeOverrides(
			modes,
			{
				ultra: {
					agent: {
						model: "fable@max",
						fallbacks: ["sol", "anthropic:claude-fable-5"],
					},
				},
			},
			warnings,
		);

		expect(warnings).toEqual([]);
		expect(modes.ultra.agent.refs).toEqual([
			...BUILTIN_ALIASES.fable,
			...BUILTIN_ALIASES.sol,
		]);
		expect(modes.ultra.agent.thinking).toBe("max");
	});
});

describe("model helpers", () => {
	it("builds every default ref chain from the built-in aliases", () => {
		expect(DEFAULT_MODES.low.agent.refs).toBe(BUILTIN_ALIASES.luna);
		expect(DEFAULT_MODES.low.oracle.refs).toBe(BUILTIN_ALIASES.sol);
		expect(DEFAULT_MODES.medium.agent.refs).toBe(BUILTIN_ALIASES.sol);
		expect(DEFAULT_MODES.medium.oracle.refs).toBe(BUILTIN_ALIASES.sol);
		expect(DEFAULT_MODES.high.agent.refs).toBe(BUILTIN_ALIASES.sol);
		expect(DEFAULT_MODES.high.oracle.refs).toBe(BUILTIN_ALIASES.fable);
		expect(DEFAULT_MODES.ultra.agent.refs).toBe(BUILTIN_ALIASES.fable);
		expect(DEFAULT_MODES.ultra.oracle.refs).toBe(BUILTIN_ALIASES.sol);
	});

	it("extracts only non-mode string templates", () => {
		expect(
			extractTemplates({
				gpt: "alex:alex/gpt-5.6",
				l: "not a template",
				ultra: "not a template",
				metadata: { model: "ignored" },
			}),
		).toEqual({ gpt: "alex:alex/gpt-5.6" });
	});

	it("substitutes single and multiple variables without recursively expanding values", () => {
		const templates = {
			provider: "alex:alex",
			family: "gpt-5.6",
			nested: "{family}-sol",
		};

		expect(substituteTemplates("{provider}/{family}-sol", templates)).toBe(
			"alex:alex/gpt-5.6-sol",
		);
		expect(substituteTemplates("{family}-sol", templates)).toBe("gpt-5.6-sol");
		expect(substituteTemplates("{nested}", templates)).toBeUndefined();
		expect(substituteTemplates("{unknown}-sol", templates)).toBeUndefined();
	});

	it("normalizes full and single-letter mode names", () => {
		expect(normalizeModeName("low")).toBe("low");
		expect(normalizeModeName("medium")).toBe("medium");
		expect(normalizeModeName("high")).toBe("high");
		expect(normalizeModeName("ultra")).toBe("ultra");
		expect(normalizeModeName("l")).toBe("low");
		expect(normalizeModeName("m")).toBe("medium");
		expect(normalizeModeName("h")).toBe("high");
		expect(normalizeModeName("u")).toBe("ultra");
		expect(normalizeModeName("L")).toBe("low");
		expect(normalizeModeName(" garbage ")).toBeUndefined();
	});

	it("parses choice shorthand with optional valid thinking suffixes", () => {
		expect(parseChoiceShorthand("anthropic:claude-fable-5@max")).toEqual({
			ref: { provider: "anthropic", id: "claude-fable-5" },
			thinking: "max",
		});
		expect(parseChoiceShorthand("vertex:claude-3-7@bogus")).toEqual({
			ref: { provider: "vertex", id: "claude-3-7@bogus" },
		});
		expect(parseChoiceShorthand("openai-codex:gpt-5.6-sol")).toEqual({
			ref: { provider: "openai-codex", id: "gpt-5.6-sol" },
		});
		expect(parseChoiceShorthand("alex/gpt-5.6-sol@xhigh")).toEqual({
			ref: { provider: "alex", id: "alex/gpt-5.6-sol" },
			thinking: "xhigh",
		});
	});

	it("parses colon and legacy refs and rejects invalid values", () => {
		expect(parseModelRef("openai-codex:gpt-5.6-sol")).toEqual({
			provider: "openai-codex",
			id: "gpt-5.6-sol",
		});
		expect(parseModelRef("alex/gpt-5.6-sol")).toEqual({
			provider: "alex",
			id: "alex/gpt-5.6-sol",
		});
		expect(parseModelRef("prov:a:b")).toEqual({ provider: "prov", id: "a:b" });
		expect(parseModelRef("garbage")).toBeUndefined();
		expect(parseModelRef(42)).toBeUndefined();
		expect(parseModelRef("")).toBeUndefined();
		expect(parseModelRef(":model")).toBeUndefined();
		expect(parseModelRef("provider:")).toBeUndefined();
	});

	it("formats refs for round-tripping", () => {
		const ref = { provider: "openrouter", id: "openai/gpt-5.6-sol:latest" };
		expect(formatModelRef(ref)).toBe("openrouter:openai/gpt-5.6-sol:latest");
		expect(parseModelRef(formatModelRef(ref))).toEqual(ref);
	});

	it("compares both provider and id", () => {
		expect(sameRef({ provider: "alex", id: "model" }, { provider: "alex", id: "model" })).toBe(
			true,
		);
		expect(sameRef({ provider: "alex", id: "model" }, { provider: "openrouter", id: "model" })).toBe(
			false,
		);
	});

	it("formats known names and generic hyphenated ids", () => {
		expect(modelDisplay("gpt-5.6-sol")).toBe("GPT-5.6 Sol");
		expect(modelDisplay("z-ai/glm-5.2")).toBe("GLM-5.2");
		expect(modelDisplay("my-great-ai-model")).toBe("My Great AI Model");
	});

	it("infers a mode across providers", () => {
		expect(inferMode(DEFAULT_MODES, { provider: "alex", id: "alex/gpt-5.6-sol" }, "xhigh")).toBe(
			"high",
		);
		expect(inferMode(DEFAULT_MODES, { provider: "openai-codex", id: "gpt-5.6-sol" }, "xhigh")).toBe(
			"high",
		);
		expect(inferMode(DEFAULT_MODES, { provider: "alex", id: "alex/gpt-5.6-sol" }, "low")).toBeUndefined();
		expect(inferMode(DEFAULT_MODES, { provider: "openai", id: "gpt-5.6-sol" }, "xhigh")).toBeUndefined();
	});

	it("validates thinking levels and mode names at their edges", () => {
		expect(isThinkingLevel("minimal")).toBe(true);
		expect(isThinkingLevel("max")).toBe(true);
		expect(isThinkingLevel("ultra")).toBe(false);
		expect(isModeName("low")).toBe(true);
		expect(isModeName("ultra")).toBe(true);
		expect(isModeName("max")).toBe(false);
	});
});
