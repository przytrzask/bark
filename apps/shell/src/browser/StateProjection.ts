/** Assemble UI state and redact private tabs and downloads for the control server. */
import { type ActionId, type BrowserState, type KeyBindings, NO_KEY_BINDINGS, Overlay } from "@bark/protocol"
import { Context, Effect, Layer } from "effect"
import { agentView } from "../private.ts"
import { Telemetry } from "../telemetry.ts"
import { BrowserImports } from "./BrowserImports.ts"
import { BrowserPrefs } from "./BrowserPrefs.ts"
import { BrowserRuntime } from "./BrowserRuntime.ts"
import { ProfileRegistry } from "./ProfileRegistry.ts"
import { SecondaryWindows } from "./SecondaryWindows.ts"
import { SiteControls } from "./SiteControls.ts"
import { makeStatePublisher } from "./state-publisher.ts"
import { WindowChrome } from "./WindowChrome.ts"
import { WorkspaceProjection } from "./WorkspaceProjection.ts"

interface StateProjectionHooks {
	readonly keyBindings?: () => KeyBindings
	readonly recordingShortcut?: () => ActionId | null
	readonly bindContextKeys?: () => void
}

interface MutableProjectionHooks {
	keyBindings: () => KeyBindings
	recordingShortcut: () => ActionId | null
	bindContextKeys: () => void
}

export class StateProjection extends Context.Service<StateProjection>()("bark/browser/StateProjection", {
	make: Effect.gen(function* () {
		const runtime = yield* BrowserRuntime
		const { unsupported, tearingDown } = runtime
		const { settings } = yield* BrowserPrefs
		const chrome = yield* WindowChrome
		const { window, ui, overlayView, icons, toasts, overlays, menus } = chrome
		const { current } = yield* ProfileRegistry
		const workspace = yield* WorkspaceProjection
		const secondaryWindows = yield* SecondaryWindows
		const siteControls = yield* SiteControls
		const imports = yield* BrowserImports
		const telemetry = yield* Telemetry
		const {
			extensionPopups,
			littleArcs,
			modWindows,
			linkRouting,
			peekShown,
			sidePanelShown,
			linkPreviewShown,
			littleArcOf,
		} = secondaryWindows
		const { isDefaultBrowser } = chrome.integration

		const hooks: MutableProjectionHooks = {
			keyBindings: () => NO_KEY_BINDINGS,
			recordingShortcut: () => null,
			bindContextKeys: () => {},
		}
		const REQUIRED_HOOKS: ReadonlyArray<keyof StateProjectionHooks> = [
			"keyBindings",
			"recordingShortcut",
			"bindContextKeys",
		]
		const registered = new Set<string>()
		const registerHooks = (next: StateProjectionHooks) => {
			for (const [key, value] of Object.entries(next)) if (value !== undefined) registered.add(key)
			if (next.keyBindings) hooks.keyBindings = next.keyBindings
			if (next.recordingShortcut) hooks.recordingShortcut = next.recordingShortcut
			if (next.bindContextKeys) hooks.bindContextKeys = next.bindContextKeys
		}
		const verifyHooks = () => {
			const missing = REQUIRED_HOOKS.filter((name) => !registered.has(name))
			if (missing.length > 0)
				throw new Error(`StateProjection missing required hooks: ${missing.join(", ")}`)
		}

		const state = (): BrowserState => ({
			...workspace.state(),
			...settings(window.isFullScreen()),
			...siteControls.state(),
			...imports.state(),
			extensionPopupShown: extensionPopups.view() !== undefined,
			pageFullScreen: chrome.fullScreenTab() !== null,
			windowKey: chrome.windowKey(),
			overlay: overlays.current(),
			...(unsupported.length > 0 && { unsupported }),
			peek: peekShown(),
			linkPreview: linkPreviewShown(),
			sidePanel: sidePanelShown(),
			menu: menus.current(),
			littleArcs: [...littleArcs.values()].map(littleArcOf),
			defaultBrowser: isDefaultBrowser(),
			usageSharing: telemetry.enabled(),
			usageAsked: telemetry.asked(),
			windowTranslucency: window.translucency(),
			linkRouting: linkRouting.current(),
			keyBindings: hooks.keyBindings(),
			recordingShortcut: hooks.recordingShortcut(),
			toast: overlays.fits() === "Toast" ? toasts.current() : null,
		})

		const agentState = () =>
			agentView(state(), {
				tabs: workspace.privateTabIds(),
				downloads: siteControls.downloads.privateIds(),
			})

		const { sendState, resetPage } = makeStatePublisher({
			current,
			tearingDown,
			state,
			ui: ui.page,
			overlay: overlayView.page,
			littleArcs,
			modWindows,
			paletteOpen: () => Overlay.guards.Palette(overlays.current()),
			prepare: () => {
				runtime.runBeforePublish()
				workspace.prepare()
				hooks.bindContextKeys()
				runtime.markPublished()
			},
			settleIcons: icons.settle,
			notifyChange: runtime.notifyChange,
		})
		runtime.setPublisher(sendState)

		return {
			registerHooks,
			verifyHooks,
			state,
			agentState,
			resetPage,
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
