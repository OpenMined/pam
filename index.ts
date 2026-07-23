import { completeSimple } from "@earendil-works/pi-ai/compat";
import type { Model, UserMessage } from "@earendil-works/pi-ai";
import { existsSync, rmSync } from "node:fs";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	fuzzyFilter,
	Input,
	matchesKey,
	truncateToWidth,
	type TUI,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	DEFAULT_MODES,
	MODE_NAMES,
	PAM_HELP_TEXT,
	USER_SETTINGS_PATH,
	applyModeOverrides,
	cloneModes,
	effectiveModeSettings,
	errorText,
	formatModelRef,
	inferMode,
	isModeName,
	isRecord,
	loadModeSettings,
	modelDisplay,
	normalizeModeName,
	positiveMod,
	resolvePendingTransition,
	sameRef,
	saveModeSettings,
	type ModeName,
	type ModeRole,
	type ModelChoice,
	type ModelRef,
	type PamMode,
} from "./settings.ts";

const STATE_ENTRY = "pam-mode-state";
const DEFAULT_MODE: ModeName = "medium";
type SettingsTarget = { mode: ModeName; role: ModeRole };
type DialAction =
	| { type: "apply"; mode: ModeName }
	| { type: "settings"; mode: ModeName };
type ApplyModeOptions = { persist?: boolean; notify?: boolean };
type PendingMode = { name: ModeName; options: ApplyModeOptions };

function canonicalModelName(model: Model<any>): string {
	const name = model.name.trim();
	const bareId = model.id.split("/").at(-1) ?? model.id;
	return name && name !== model.id && name !== bareId && !name.includes("/") ? name : modelDisplay(model.id);
}

function refreshModeDisplays(modes: Record<ModeName, PamMode>, ctx: ExtensionContext): void {
	for (const modeName of MODE_NAMES) {
		for (const role of ["agent", "oracle"] as const) {
			const choice = modes[modeName][role];
			const model = findModel(ctx, choice.refs);
			choice.display = model ? canonicalModelName(model) : modelDisplay(choice.refs[0].id);
		}
	}
}

type StoredMode = { mode: ModeName | null };

const OracleParams = Type.Object({
	question: Type.String({
		description: "The concrete question, plan, or proposed change for the oracle to review",
	}),
	context: Type.Optional(
		Type.String({
			description: "Relevant code, constraints, evidence, or reasoning needed for an informed second opinion",
		}),
	),
});

export default function pam(pi: ExtensionAPI) {
	let modes = cloneModes(DEFAULT_MODES);
	let activeMode: ModeName | undefined;
	let applyingMode = false;
	let dialOpen = false;
	let settingsOpen = false;
	let loadedUserSettingsPath: string | undefined;
	let modesOverridesApplied = false;
	let pendingMode: PendingMode | undefined;
	let turnId: string | undefined;
	let removeTerminalShortcut: (() => void) | undefined;

	const updateStatus = (ctx: ExtensionContext) => {
		if (pendingMode) {
			const current = activeMode ? modes[activeMode] : undefined;
			const color = current?.color ?? modes[pendingMode.name].color;
			const label = `pam:${current?.name ?? ""}→${pendingMode.name}`;
			ctx.ui.setStatus("pam", ctx.ui.theme.fg(color, label));
			return;
		}
		if (!activeMode) {
			ctx.ui.setStatus("pam", undefined);
			return;
		}
		const mode = modes[activeMode];
		ctx.ui.setStatus("pam", ctx.ui.theme.fg(mode.color, `pam:${mode.name}`));
	};

	const persistMode = (mode: ModeName | null) => {
		pi.appendEntry<StoredMode>(STATE_ENTRY, { mode });
	};

	const restoreMode = (ctx: ExtensionContext): ModeName | null | undefined => {
		const entry = ctx.sessionManager
			.getBranch()
			.filter(
				(item: { type: string; customType?: string }) =>
					item.type === "custom" && item.customType === STATE_ENTRY,
			)
			.pop() as { data?: StoredMode } | undefined;
		return entry?.data?.mode;
	};

	const clearMode = (ctx: ExtensionContext, persist = true) => {
		pendingMode = undefined;
		if (!activeMode) {
			updateStatus(ctx);
			return;
		}
		activeMode = undefined;
		if (persist) persistMode(null);
		updateStatus(ctx);
	};

	const applyMode = async (
		name: ModeName,
		ctx: ExtensionContext,
		options: ApplyModeOptions = {},
		notifyQueued = true,
	): Promise<boolean> => {
		const mode = modes[name];
		const model = findModel(ctx, mode.agent.refs);
		if (!model) {
			if (ctx.hasUI) {
				ctx.ui.notify(missingModelMessage(name, "agent", mode.agent.refs), "error");
			}
			return false;
		}
		if (!ctx.isIdle()) {
			const transition = resolvePendingTransition(activeMode, pendingMode?.name, name);
			pendingMode = transition.pending ? { name: transition.pending, options } : undefined;
			updateStatus(ctx);
			if (notifyQueued && ctx.hasUI) {
				ctx.ui.notify(
					transition.status === "cancelled"
						? `Pam ${name} already active; queued change cancelled`
						: `Pam ${name} queued; applies when the current turn finishes`,
					"info",
				);
			}
			return true;
		}

		applyingMode = true;
		try {
			const selected = await pi.setModel(withReasoning(model));
			if (!selected) {
				if (ctx.hasUI) ctx.ui.notify(`Pam could not authenticate ${model.id}`, "error");
				return false;
			}
			pi.setThinkingLevel(mode.agent.thinking);
			activeMode = name;
			if (options.persist !== false) persistMode(name);
			updateStatus(ctx);
			if (options.notify !== false && ctx.hasUI) {
				ctx.ui.notify(
					`Pam ${name}: ${mode.agent.display} ${mode.agent.thinking} · oracle ${mode.oracle.display} ${mode.oracle.thinking}`,
					"info",
				);
			}
			return true;
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`Pam could not switch modes: ${errorText(error)}`, "error");
			return false;
		} finally {
			applyingMode = false;
		}
	};

	let showSettings: (ctx: ExtensionContext) => Promise<void>;

	const showDial = async (ctx: ExtensionContext): Promise<void> => {
		if (ctx.mode !== "tui") {
			if (ctx.hasUI) ctx.ui.notify("Use /pam low|medium|high|ultra outside the TUI", "warning");
			return;
		}
		if (dialOpen) return;

		let initial = activeMode ?? inferMode(modes, ctx.model, pi.getThinkingLevel()) ?? DEFAULT_MODE;
		while (true) {
			let action: DialAction | undefined;
			dialOpen = true;
			try {
				action = await ctx.ui.custom<DialAction | undefined>(
					(tui, theme, _keybindings, done) => new PamDial(tui, theme, modes, initial, done),
					{
						overlay: true,
						overlayOptions: {
							anchor: "center",
							width: "90%",
							minWidth: 48,
							maxHeight: 18,
							margin: 1,
						},
					},
				);
			} finally {
				dialOpen = false;
			}

			if (!action) return;
			if (action.type === "apply") {
				await applyMode(action.mode, ctx);
				return;
			}

			initial = action.mode;
			await showSettings(ctx);
		}
	};

	showSettings = async (ctx: ExtensionContext): Promise<void> => {
		if (ctx.mode !== "tui") {
			if (ctx.hasUI) {
				ctx.ui.notify(`${settingsSummary(modes)}\nEdit ${USER_SETTINGS_PATH}, then run /reload.`, "info");
			}
			return;
		}
		if (settingsOpen) return;

		ctx.modelRegistry.refresh();
		refreshModeDisplays(modes, ctx);
		const registryError = ctx.modelRegistry.getError();
		if (registryError) ctx.ui.notify(`Pi model catalog: ${registryError}`, "warning");
		const availableModels = ctx.modelRegistry
			.getAvailable()
			.sort(
				(left, right) =>
					left.provider.localeCompare(right.provider) || left.id.localeCompare(right.id),
			);
		if (availableModels.length === 0) {
			ctx.ui.notify("No models available. Log in with /login first.", "error");
			return;
		}

		settingsOpen = true;
		try {
			let lastTarget: SettingsTarget | undefined;
			while (true) {
				const target = await ctx.ui.custom<SettingsTarget | undefined>(
					(tui, theme, _keybindings, done) =>
						new PamSettingsMenu(tui, theme, modes, lastTarget, done),
					{
						overlay: true,
						overlayOptions: {
							anchor: "center",
							width: "90%",
							minWidth: 54,
							maxHeight: 20,
							margin: 1,
						},
					},
				);
				if (!target) return;
				lastTarget = target;

				const choice = modes[target.mode][target.role];
				const selectedModel = await ctx.ui.custom<Model<any> | undefined>(
					(tui, theme, _keybindings, done) =>
						new PamModelPicker(tui, theme, availableModels, choice.refs[0], target, done),
					{
						overlay: true,
						overlayOptions: {
							anchor: "center",
							width: "90%",
							minWidth: 54,
							maxHeight: 20,
							margin: 1,
						},
					},
				);
				if (!selectedModel) continue;

				const previous = { ...choice, refs: choice.refs.map((ref) => ({ ...ref })) };
				choice.refs = [{ provider: selectedModel.provider, id: selectedModel.id }];
				choice.display = canonicalModelName(selectedModel);
				try {
					saveModeSettings(modes);
				} catch (error) {
					modes[target.mode][target.role] = previous;
					ctx.ui.notify(`Could not save Pam settings: ${errorText(error)}`, "error");
					continue;
				}

				if (activeMode === target.mode && target.role === "agent") {
					await applyMode(target.mode, ctx, { persist: false, notify: false });
				}
				ctx.ui.notify(
					`Pam ${target.mode} ${target.role}: ${selectedModel.provider}:${selectedModel.id}`,
					"info",
				);
			}
		} finally {
			settingsOpen = false;
		}
	};

	const bindTerminalShortcut = (ctx: ExtensionContext) => {
		removeTerminalShortcut?.();
		removeTerminalShortcut = undefined;
		if (ctx.mode !== "tui") return;
		removeTerminalShortcut = ctx.ui.onTerminalInput((data) => {
			if (!matchesKey(data, "ctrl+s")) return;
			if (!dialOpen && !settingsOpen) void showDial(ctx);
			return { consume: true };
		});
	};

	pi.registerFlag("mode", {
		description: "Start with a Pam mode (low|medium|high|ultra|off)",
		type: "string",
	});
	pi.registerFlag("pam", {
		description: "Alias of --mode",
		type: "string",
	});
	pi.registerFlag("modes", {
		description: "JSON overriding mode models for this run (same schema as pam-settings.json)",
		type: "string",
	});

	pi.registerCommand("pam", {
		description: "Open Pam's capability dial or show its model settings",
		getArgumentCompletions: (prefix) => {
			const choices = [...MODE_NAMES, "settings", "show", "save", "reset", "off", "help"].filter(
				(name) => name.startsWith(prefix),
			);
			return choices.length > 0 ? choices.map((name) => ({ value: name, label: name })) : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const requested = args.trim().toLowerCase();
			if (!requested) {
				await showDial(ctx);
				return;
			}
			if (requested === "settings") {
				await showSettings(ctx);
				return;
			}
			if (requested === "help") {
				if (ctx.hasUI) {
					ctx.ui.notify(PAM_HELP_TEXT, "info");
				} else {
					console.log(PAM_HELP_TEXT);
				}
				return;
			}
			if (requested === "show") {
				ctx.modelRegistry.refresh();
				const sourceParts = ["defaults"];
				if (loadedUserSettingsPath) sourceParts.push(loadedUserSettingsPath);
				if (modesOverridesApplied) sourceParts.push("--modes overrides (this run)");
				console.log(`# source: ${sourceParts.join(" + ")}`);
				console.log(JSON.stringify(effectiveModeSettings(modes, activeMode), null, 2));
				for (const modeName of MODE_NAMES) {
					for (const role of ["agent", "oracle"] as const) {
						for (const ref of modes[modeName][role].refs) {
							if (!findModel(ctx, [ref])) {
								console.log(
									`warning: ${modeName}.${role} ${formatModelRef(ref)} not in catalog`,
								);
							}
						}
					}
				}
				return;
			}
			if (requested === "save") {
				saveModeSettings(modes);
				const message = `Pam settings saved to ${USER_SETTINGS_PATH}`;
				if (ctx.hasUI) {
					ctx.ui.notify(message, "info");
				} else {
					console.log(message);
				}
				return;
			}
			if (requested === "reset") {
				if (!existsSync(USER_SETTINGS_PATH)) {
					const message = "Pam is already using its defaults";
					if (ctx.hasUI) {
						ctx.ui.notify(message, "info");
					} else {
						console.log(message);
					}
					return;
				}
				if (ctx.hasUI) {
					const confirmed = await ctx.ui.confirm(
						"Delete ~/.pi/agent/pam-settings.json and restore Pam defaults?",
						"",
					);
					if (!confirmed) {
						ctx.ui.notify("Pam reset cancelled", "info");
						return;
					}
				}
				try {
					rmSync(USER_SETTINGS_PATH);
				} catch (error) {
					const message = `Could not reset Pam settings: ${errorText(error)}`;
					if (ctx.hasUI) {
						ctx.ui.notify(message, "error");
					} else {
						console.log(message);
					}
					return;
				}
				modes = cloneModes(DEFAULT_MODES);
				refreshModeDisplays(modes, ctx);
				loadedUserSettingsPath = undefined;
				modesOverridesApplied = false;
				if (activeMode) await applyMode(activeMode, ctx, { persist: false, notify: false });
				updateStatus(ctx);
				const message = "Pam settings reset to defaults";
				if (ctx.hasUI) {
					ctx.ui.notify(message, "info");
				} else {
					console.log(message);
				}
				return;
			}
			if (requested === "off") {
				clearMode(ctx);
				ctx.ui.notify("Pam mode disabled; the current model was left unchanged", "info");
				return;
			}
			const modeName = normalizeModeName(requested);
			if (!modeName) {
				ctx.ui.notify(
					`Unknown Pam mode '${requested}'. Use low, medium, high, ultra, settings, show, save, reset, or off. Run /pam help for usage.`,
					"error",
				);
				return;
			}
			await applyMode(modeName, ctx);
		},
	});

	pi.registerTool({
		name: "pam_oracle",
		label: "Pam Oracle",
		description:
			"Ask Pam's mode-specific oracle model for an independent second opinion. Use it for consequential plans, subtle bugs, architecture choices, or review when the active Pam instructions call for it. Include enough context for the oracle to reason independently.",
		promptGuidelines: [
			"Use pam_oracle when an independent model review could catch an expensive mistake.",
			"State a concrete question and include the relevant evidence or proposed approach in context.",
			"Treat the response as advice: reconcile it with repository evidence before acting.",
		],
		parameters: OracleParams,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (!activeMode) throw new Error("Pam mode is not active. Select one with /pam first.");

			const mode = modes[activeMode];
			const model = findModel(ctx, mode.oracle.refs);
			if (!model) throw new Error(missingModelMessage(activeMode, "oracle", mode.oracle.refs));
			const oracleModel = withReasoning(model);
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(oracleModel);
			if (!auth.ok) throw new Error(auth.error);
			if (!auth.apiKey) throw new Error(`No API key is available for ${oracleModel.id}`);
			const headers = {
				...auth.headers,
				"x-session-id": ctx.sessionManager.getSessionId(),
				...(turnId ? { "x-pi-turn-id": turnId } : {}),
			};

			onUpdate?.({
				content: [{ type: "text", text: `Consulting ${mode.oracle.display} (${mode.oracle.thinking})…` }],
				details: { mode: activeMode, model: oracleModel.id, thinking: mode.oracle.thinking },
			});

			const userMessage: UserMessage = {
				role: "user",
				content: [
					{
						type: "text",
						text: params.context
							? `Question:\n${params.question}\n\nContext:\n${params.context}`
							: params.question,
					},
				],
				timestamp: Date.now(),
			};

			const response = await completeSimple(
				oracleModel,
				{
					systemPrompt: oracleSystemPrompt(activeMode),
					messages: [userMessage],
				},
				{
					apiKey: auth.apiKey,
					headers,
					env: auth.env,
					reasoning: mode.oracle.thinking,
					signal,
				},
			);

			if (response.stopReason === "error" || response.stopReason === "aborted") {
				throw new Error(response.errorMessage ?? `Oracle stopped: ${response.stopReason}`);
			}
			const text = response.content
				.filter((part): part is Extract<(typeof response.content)[number], { type: "text" }> => part.type === "text")
				.map((part) => part.text)
				.join("\n")
				.trim();
			if (!text) throw new Error(`Oracle returned no text (${response.stopReason})`);

			return {
				content: [{ type: "text", text }],
				details: {
					mode: activeMode,
					model: oracleModel.id,
					thinking: mode.oracle.thinking,
					stopReason: response.stopReason,
				},
			};
		},
	});

	pi.on("before_agent_start", (event) => {
		if (!activeMode) return;
		return {
			systemPrompt: `${event.systemPrompt}\n\n${modes[activeMode].instructions}`,
		};
	});

	pi.on("turn_start", (event) => {
		turnId = String(event.turnIndex);
	});

	pi.on("model_select", (_event, ctx) => {
		if (!applyingMode) clearMode(ctx);
	});

	pi.on("thinking_level_select", (_event, ctx) => {
		if (!applyingMode) clearMode(ctx);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		if (!pendingMode) return;
		if (!ctx.isIdle()) {
			updateStatus(ctx);
			return;
		}
		const pending = pendingMode;
		pendingMode = undefined;
		await applyMode(pending.name, ctx, pending.options, false);
	});

	pi.on("session_start", async (_event, ctx) => {
		pendingMode = undefined;
		const loaded = loadModeSettings();
		modes = loaded.modes;
		loadedUserSettingsPath = loaded.sourcePath === USER_SETTINGS_PATH ? loaded.sourcePath : undefined;
		modesOverridesApplied = false;
		const overrideWarnings: string[] = [];
		const modesFlagValue = pi.getFlag("modes");
		if (typeof modesFlagValue === "string" && modesFlagValue.length > 0) {
			try {
				const parsed = JSON.parse(modesFlagValue);
				applyModeOverrides(modes, parsed, overrideWarnings);
				modesOverridesApplied = isRecord(parsed);
			} catch (error) {
				ctx.ui.notify(`Pam --modes is not valid JSON: ${errorText(error)}; ignoring it`, "warning");
			}
		}
		refreshModeDisplays(modes, ctx);
		for (const warning of [...loaded.warnings, ...overrideWarnings]) {
			ctx.ui.notify(`Pam settings: ${warning}`, "warning");
		}
		bindTerminalShortcut(ctx);
		const modeFlagValue = pi.getFlag("mode");
		const modeFlagSet = typeof modeFlagValue === "string" && modeFlagValue.trim().length > 0;
		const pamFlagValue = modeFlagSet ? undefined : pi.getFlag("pam");
		const flagValue = modeFlagSet
			? modeFlagValue
			: typeof pamFlagValue === "string" && pamFlagValue.trim().length > 0
				? pamFlagValue
				: undefined;
		const flagName = modeFlagSet ? "--mode" : "--pam";
		const normalizedFlagValue = typeof flagValue === "string" ? flagValue.trim().toLowerCase() : undefined;
		if (normalizedFlagValue === "off") {
			activeMode = undefined;
			persistMode(null);
			updateStatus(ctx);
			return;
		}
		const flagMode = typeof flagValue === "string" ? normalizeModeName(flagValue) : undefined;
		if (flagMode) {
			await applyMode(flagMode, ctx, { notify: false });
			return;
		}
		if (typeof flagValue === "string" && flagValue.length > 0) {
			ctx.ui.notify(
				`Unknown Pam mode '${flagValue}' from ${flagName}. Use low, medium, high, ultra, or off.`,
				"warning",
			);
		}
		const restored = restoreMode(ctx);
		if (restored && isModeName(restored)) {
			await applyMode(restored, ctx, { persist: false, notify: false });
			return;
		}
		if (restored === null) {
			activeMode = undefined;
			updateStatus(ctx);
			return;
		}
		await applyMode(DEFAULT_MODE, ctx, { notify: false });
	});

	pi.on("session_tree", (_event, ctx) => {
		const restored = restoreMode(ctx);
		activeMode = restored && isModeName(restored) ? restored : undefined;
		updateStatus(ctx);
	});

	pi.on("session_shutdown", () => {
		removeTerminalShortcut?.();
		removeTerminalShortcut = undefined;
	});
}

class PamSettingsMenu {
	private readonly targets: SettingsTarget[] = MODE_NAMES.flatMap((mode) => [
		{ mode, role: "agent" },
		{ mode, role: "oracle" },
	]);
	private selected = 0;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly modes: Record<ModeName, PamMode>,
		initial: SettingsTarget | undefined,
		private readonly done: (target: SettingsTarget | undefined) => void,
	) {
		if (initial) {
			const index = this.targets.findIndex(
				(target) => target.mode === initial.mode && target.role === initial.role,
			);
			if (index >= 0) this.selected = index;
		}
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.done(undefined);
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			this.done(this.targets[this.selected]);
			return;
		}
		if (matchesKey(data, "up")) {
			this.selected = this.selected === 0 ? this.targets.length - 1 : this.selected - 1;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.selected = this.selected === this.targets.length - 1 ? 0 : this.selected + 1;
			this.tui.requestRender();
		}
	}

	render(width: number): string[] {
		const th = this.theme;
		const innerWidth = Math.max(1, width - 2);
		const contentWidth = Math.max(1, innerWidth - 4);
		const lines = [th.fg("border", `╭${"─".repeat(innerWidth)}╮`)];
		const row = (content = "") => framedRow(th, content, innerWidth, 2);

		lines.push(row(th.bold("Pam model settings")));
		lines.push(row(th.fg("muted", "Choose a tier and role to change its primary model")));
		lines.push(row(""));
		for (let index = 0; index < this.targets.length; index++) {
			const target = this.targets[index];
			const choice = this.modes[target.mode][target.role];
			const prefix = index === this.selected ? th.fg("accent", "› ") : "  ";
			const mode = modeText(th, this.modes[target.mode], target.mode.padEnd(7));
			const role = th.fg("text", target.role.padEnd(8));
			const name = index === this.selected ? th.fg("accent", choice.display) : th.fg("text", choice.display);
			const id = th.fg("dim", `  ${formatModelRef(choice.refs[0])}`);
			lines.push(row(truncateToWidth(`${prefix}${mode}${role}${name}${id}`, contentWidth)));
		}
		lines.push(row(""));
		lines.push(row(th.fg("dim", "↑↓ choose  ·  enter pick model  ·  esc close")));
		lines.push(th.fg("border", `╰${"─".repeat(innerWidth)}╯`));
		return lines;
	}

	invalidate(): void {}
}

class PamModelPicker {
	private readonly input = new Input();
	private filtered: Model<any>[];
	private selected = 0;
	private _focused = false;

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly models: Model<any>[],
		private readonly currentRef: ModelRef,
		private readonly target: SettingsTarget,
		private readonly done: (model: Model<any> | undefined) => void,
	) {
		this.filtered = models;
		const current = models.findIndex((model) => sameRef(model, currentRef));
		this.selected = current >= 0 ? current : 0;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.done(undefined);
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			const selected = this.filtered[this.selected];
			if (selected) this.done(selected);
			return;
		}
		if (matchesKey(data, "up")) {
			if (this.filtered.length > 0) {
				this.selected = this.selected === 0 ? this.filtered.length - 1 : this.selected - 1;
			}
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			if (this.filtered.length > 0) {
				this.selected = this.selected === this.filtered.length - 1 ? 0 : this.selected + 1;
			}
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
			const direction = matchesKey(data, "pageUp") ? -1 : 1;
			this.selected = Math.max(0, Math.min(this.filtered.length - 1, this.selected + direction * 8));
			this.tui.requestRender();
			return;
		}

		this.input.handleInput(data);
		const query = this.input.getValue().trim();
		this.filtered = query
			? fuzzyFilter(this.models, query, (model) => `${model.provider}:${model.id} ${model.name}`)
			: this.models;
		this.selected = 0;
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const th = this.theme;
		const innerWidth = Math.max(1, width - 2);
		const contentWidth = Math.max(1, innerWidth - 4);
		const lines = [th.fg("border", `╭${"─".repeat(innerWidth)}╮`)];
		const row = (content = "") => framedRow(th, content, innerWidth, 2);

		lines.push(
			row(
				`${th.bold("Pick model for ")}${modeText(th, DEFAULT_MODES[this.target.mode], this.target.mode)} ${this.target.role}`,
			),
		);
		const inputLine = this.input.render(Math.max(1, contentWidth - 8))[0] ?? "";
		lines.push(row(`${th.fg("muted", "Search: ")}${inputLine}`));
		lines.push(row(""));

		const maxVisible = 8;
		const start = Math.max(
			0,
			Math.min(this.selected - Math.floor(maxVisible / 2), Math.max(0, this.filtered.length - maxVisible)),
		);
		const end = Math.min(start + maxVisible, this.filtered.length);
		if (this.filtered.length === 0) {
			lines.push(row(th.fg("warning", "No models available. Log in with /login first.")));
		} else {
			for (let index = start; index < end; index++) {
				const model = this.filtered[index];
				const isSelected = index === this.selected;
				const prefix = isSelected ? th.fg("accent", "› ") : "  ";
				const check = sameRef(model, this.currentRef) ? th.fg("success", " ✓") : "";
				const friendlyName = canonicalModelName(model);
				const name = isSelected ? th.fg("accent", friendlyName) : th.fg("text", friendlyName);
				const id = th.fg("dim", `  ${model.provider}:${model.id}`);
				lines.push(row(truncateToWidth(`${prefix}${name}${check}${id}`, contentWidth)));
			}
			lines.push(row(th.fg("dim", `${this.selected + 1}/${this.filtered.length} available models`)));
		}
		lines.push(row(""));
		lines.push(row(th.fg("dim", "type to search  ·  ↑↓ choose  ·  enter save  ·  esc back")));
		lines.push(th.fg("border", `╰${"─".repeat(innerWidth)}╯`));
		return lines;
	}

	invalidate(): void {
		this.input.invalidate();
	}
}

class PamDial {
	private selected: number;
	private phase = 0;
	private interval: ReturnType<typeof setInterval> | undefined;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly modes: Record<ModeName, PamMode>,
		initial: ModeName,
		private readonly done: (action: DialAction | undefined) => void,
	) {
		this.selected = MODE_NAMES.indexOf(initial);
		this.interval = setInterval(() => {
			this.phase++;
			this.tui.requestRender();
		}, 90);
	}

	handleInput(data: string): void {
		if (matchesKey(data, "ctrl+c")) {
			this.finish(undefined);
			return;
		}
		if (matchesKey(data, "escape")) {
			this.finish(undefined);
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			this.finish({ type: "apply", mode: MODE_NAMES[this.selected] });
			return;
		}
		if (data === "s" || data === "S") {
			this.finish({ type: "settings", mode: MODE_NAMES[this.selected] });
			return;
		}
		if (matchesKey(data, "left") || matchesKey(data, "up")) {
			this.selected = Math.max(0, this.selected - 1);
			this.phase = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "right") || matchesKey(data, "down")) {
			this.selected = Math.min(MODE_NAMES.length - 1, this.selected + 1);
			this.phase = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "home")) {
			this.selected = 0;
			this.phase = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "end")) {
			this.selected = MODE_NAMES.length - 1;
			this.phase = 0;
			this.tui.requestRender();
		}
	}

	private finish(action: DialAction | undefined): void {
		this.dispose();
		this.done(action);
	}

	render(width: number): string[] {
		const th = this.theme;
		const innerWidth = Math.max(1, width - 2);
		const sidePadding = innerWidth >= 54 ? 3 : 1;
		const contentWidth = Math.max(1, innerWidth - sidePadding * 2);
		const selectedMode = this.modes[MODE_NAMES[this.selected]];
		const sheenPhase = Math.floor(this.phase / 2);
		const agentTextLength = choiceDisplay(selectedMode.agent).length;
		const oracleTextLength = choiceDisplay(selectedMode.oracle).length;
		const sheenGap = 6;
		const agentSheenStart = 0;
		const oracleSheenStart = agentSheenStart + agentTextLength + sheenGap;
		const descriptionSheenStart = oracleSheenStart + oracleTextLength + sheenGap;
		const sheenCycleLength = descriptionSheenStart + selectedMode.description.length + sheenGap;
		const lines: string[] = [];
		let rowIndex = 0;

		const row = (content = "") => {
			const padded = `${" ".repeat(sidePadding)}${content}`;
			const left = electricSide(th, selectedMode, this.phase, rowIndex, 0);
			const right = electricSide(th, selectedMode, this.phase, rowIndex, 5);
			rowIndex++;
			return left + truncateToWidth(padded, innerWidth, "", true) + right;
		};

		lines.push(electricBorder(th, selectedMode, innerWidth, this.phase, false));
		lines.push(row(""));
		lines.push(row(renderDots(th, selectedMode, this.selected, contentWidth)));
		lines.push(row(renderLabels(th, this.modes, this.selected, contentWidth)));
		lines.push(row(""));
		lines.push(
			row(
				detailLine(
					th,
					"Agent:",
					selectedMode.agent,
					selectedMode,
					sheenPhase,
					agentSheenStart,
					sheenCycleLength,
				),
			),
		);
		lines.push(
			row(
				detailLine(
					th,
					"Oracle:",
					selectedMode.oracle,
					selectedMode,
					sheenPhase,
					oracleSheenStart,
					sheenCycleLength,
				),
			),
		);
		lines.push(row(""));
		const glowingDescription = sheenText(
			th,
			selectedMode,
			selectedMode.description,
			sheenPhase,
			descriptionSheenStart,
			sheenCycleLength,
			"muted",
		);
		for (const descriptionLine of wrapTextWithAnsi(glowingDescription, contentWidth)) {
			lines.push(row(descriptionLine));
		}
		lines.push(row(""));
		lines.push(row(th.fg("dim", "←→ choose  ·  enter apply  ·  s settings  ·  esc cancel")));
		lines.push(electricBorder(th, selectedMode, innerWidth, this.phase + 11, true));
		return lines;
	}

	invalidate(): void {}

	dispose(): void {
		if (this.interval) {
			clearInterval(this.interval);
			this.interval = undefined;
		}
	}
}

function framedRow(theme: Theme, content: string, innerWidth: number, sidePadding: number): string {
	const padded = `${" ".repeat(sidePadding)}${content}`;
	return theme.fg("border", "│") + truncateToWidth(padded, innerWidth, "", true) + theme.fg("border", "│");
}

function electricBorder(
	theme: Theme,
	mode: PamMode,
	innerWidth: number,
	phase: number,
	bottom: boolean,
): string {
	const rippleRadius = mode.name === "medium" ? 3 : mode.name === "high" ? 4 : 2;
	const hotspot = bottom
		? innerWidth - 1 - positiveMod(phase, innerWidth)
		: positiveMod(phase, innerWidth);
	let rail = "";
	for (let index = 0; index < innerWidth; index++) {
		const directDistance = Math.abs(index - hotspot);
		const distance = Math.min(directDistance, innerWidth - directDistance);
		if (distance === 0) {
			rail += theme.fg("text", theme.bold("━"));
		} else if (distance <= rippleRadius) {
			rail += modeText(theme, mode, theme.bold("╍"));
		} else {
			rail += energeticModeText(theme, mode, "─");
		}
	}
	const left = modeText(theme, mode, theme.bold(bottom ? "╰" : "╭"));
	const right = modeText(theme, mode, theme.bold(bottom ? "╯" : "╮"));
	return `${left}${rail}${right}`;
}

function electricSide(theme: Theme, mode: PamMode, phase: number, row: number, offset: number): string {
	const period = mode.name === "medium" ? 12 : mode.name === "high" ? 10 : 14;
	const pulse = positiveMod(phase - row * 2 + offset, period);
	if (pulse === 0) return theme.fg("text", theme.bold("┃"));
	if (pulse <= 2 || pulse >= period - 1) return modeText(theme, mode, theme.bold("╏"));
	return energeticModeText(theme, mode, "│");
}

function renderDots(theme: Theme, mode: PamMode, selected: number, width: number): string {
	const dotCount = Math.max(8, Math.floor((width + 1) / 2));
	const activeCount = 1 + Math.round((selected / (MODE_NAMES.length - 1)) * (dotCount - 1));
	return Array.from({ length: dotCount }, (_, index) => {
		const dot =
			index === activeCount - 1
				? theme.fg("text", theme.bold("●"))
				: index >= activeCount
				? theme.fg("dim", "•")
				: energeticModeText(theme, mode, "•");
		return index === dotCount - 1 ? dot : `${dot} `;
	}).join("");
}

function renderLabels(
	theme: Theme,
	modes: Record<ModeName, PamMode>,
	selected: number,
	width: number,
): string {
	const positions = [0, Math.floor(width / 3), Math.floor((2 * width) / 3), width - MODE_NAMES[3].length];
	let cursor = 0;
	let line = "";
	for (let index = 0; index < MODE_NAMES.length; index++) {
		const name = MODE_NAMES[index];
		const position = Math.max(cursor, positions[index]);
		line += " ".repeat(Math.max(0, position - cursor));
		line +=
			index === selected
				? modeText(theme, modes[name], theme.bold(name))
				: theme.fg("muted", name);
		cursor = position + name.length;
	}
	return line;
}

function detailLine(
	theme: Theme,
	label: string,
	choice: ModelChoice,
	mode: PamMode,
	phase: number,
	start: number,
	cycleLength: number,
): string {
	const value = choiceDisplay(choice);
	return `${theme.fg("text", label.padEnd(9))}${sheenText(theme, mode, value, phase, start, cycleLength, "muted")}`;
}

function choiceDisplay(choice: ModelChoice): string {
	return `${choice.display} ${choice.thinking}`;
}

function sheenText(
	theme: Theme,
	mode: PamMode,
	text: string,
	phase: number,
	start: number,
	cycleLength: number,
	base: "mode" | "muted",
): string {
	const hotspot = positiveMod(phase, cycleLength) - start;
	return [...text]
		.map((character, index) => {
			if (character === " ") return character;
			const distance = Math.abs(index - hotspot);
			if (distance === 0) return theme.fg("text", theme.bold(character));
			if (distance === 1) return modeText(theme, mode, theme.bold(character));
			return base === "mode" ? modeText(theme, mode, theme.bold(character)) : theme.fg("muted", character);
		})
		.join("");
}

function modeText(theme: Theme, mode: PamMode, text: string): string {
	return theme.fg(mode.color, text);
}

function energeticModeText(theme: Theme, mode: PamMode, text: string): string {
	const styled = mode.name === "medium" || mode.name === "high" ? theme.bold(text) : text;
	return modeText(theme, mode, styled);
}

function findModel(ctx: ExtensionContext, refs: readonly ModelRef[]): Model<any> | undefined {
	for (const ref of refs) {
		const model = ctx.modelRegistry.find(ref.provider, ref.id);
		if (model) return model;
	}
	return undefined;
}

function withReasoning(model: Model<any>): Model<any> {
	return model.reasoning ? model : { ...model, reasoning: true };
}

function missingModelMessage(mode: ModeName, role: ModeRole, refs: readonly ModelRef[]): string {
	return `Pam ${mode} ${role} could not find ${refs.map(formatModelRef).join(" or ")} in Pi's model catalog. Log in to a provider with /login, install Alex and run 'alex connect pi', or edit ${USER_SETTINGS_PATH}, then restart Pi.`;
}

function settingsSummary(modes: Record<ModeName, PamMode>): string {
	return MODE_NAMES.map((name) => {
		const mode = modes[name];
		return `${name}: agent ${formatModelRef(mode.agent.refs[0])} (${mode.agent.thinking}), oracle ${formatModelRef(mode.oracle.refs[0])} (${mode.oracle.thinking})`;
	}).join("\n");
}

function oracleSystemPrompt(mode: ModeName): string {
	return [
		`You are the independent oracle for Pam's ${mode} mode.`,
		"Review the supplied question and context on their merits.",
		"Look especially for false assumptions, missed edge cases, simpler alternatives, and verification gaps.",
		"Do not use tools or pretend to inspect anything not included in the context.",
		"Give a decisive, concise recommendation and clearly label uncertainty.",
	].join(" ");
}
