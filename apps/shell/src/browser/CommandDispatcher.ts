/** Route all actions through the same focus, availability and usage checks. */
import { type ActionId, actionAvailable, actionSupported, Overlay, ShellCommand } from "@bark/protocol"
import { Context, Effect, Layer, Match } from "effect"
import { constVoid } from "effect/Function"
import { Haptics } from "../haptics.ts"
import { Telemetry } from "../telemetry.ts"
import { updatedCardUrl } from "../updates.ts"
import { type ActionSource, actionUsage } from "../usage.ts"
import { AgentControl } from "./AgentControl.ts"
import { ApplicationCommands } from "./ApplicationCommands.ts"
import { BrowserHistory } from "./BrowserHistory.ts"
import { BrowserImports } from "./BrowserImports.ts"
import { BrowserPrefs } from "./BrowserPrefs.ts"
import { BrowserRuntime } from "./BrowserRuntime.ts"
import type { ActionHandlers, CommandHandlers, FeatureCommands } from "./commands.ts"
import { ExtensionsAndMods } from "./ExtensionsAndMods.ts"
import { isPageAction, NavigationCommands } from "./NavigationCommands.ts"
import { ProfileRegistry } from "./ProfileRegistry.ts"
import { SecondaryWindows } from "./SecondaryWindows.ts"
import { makeShortcuts } from "./shortcuts.ts"
import { SiteControls } from "./SiteControls.ts"
import { StateProjection } from "./StateProjection.ts"
import { TabStore } from "./TabStore.ts"
import { TOAST_MS } from "./toast.ts"
import { WindowChrome } from "./WindowChrome.ts"

/** Install shortcuts only once, after all action handlers exist. */
const bindActions = Effect.fn("Browser.bindActions")(function* (
	actions: ActionHandlers,
	runPageAction: NavigationCommands["Service"]["runPageAction"],
) {
	const { unsupported, clock, runFork, cell, publish } = yield* BrowserRuntime
	const { savedBindings, saveKeyBindings, prefs, changeLayout } = yield* BrowserPrefs
	const chrome = yield* WindowChrome
	const { window, overlays, toasts } = chrome
	const { current } = yield* ProfileRegistry
	const tabStore = yield* TabStore
	const { active, switcher, selectTabAt, selectProfileAt, splitView } = tabStore
	const secondaryWindows = yield* SecondaryWindows
	const { littleArcs, modWindows, littleArcWindows, peekCard, linkRouting } = secondaryWindows
	const stateProjection = yield* StateProjection
	const { state } = stateProjection
	const telemetry = yield* Telemetry

	const runAction = (id: ActionId, reopenable: boolean): void => {
		if (id !== "RecentTab" && id !== "RecentTabBackward") switcher.end(true)
		if (!actionAvailable(id, state())) return
		Match.value(id).pipe(
			Match.whenOr("NewTab", "OpenLocation", "SplitView", "NewLittleArc", constVoid),
			Match.orElse(() => overlays.closeIfShowing("Palette")),
		)
		Match.value(id).pipe(
			Match.whenOr("GoBack", "GoForward", "Reload", "ReloadWithoutCache", "ClearCacheAndReload", () =>
				linkRouting.stopWatchingPage(active()),
			),
			Match.orElse(constVoid),
		)
		actions[id](active(), reopenable)
	}

	const runUserAction = (id: ActionId, from: ActionSource, reopenable: boolean): void => {
		if (!actionSupported(id, { unsupported })) return
		if (!current().private) telemetry.record(actionUsage(id, from))
		const panel = secondaryWindows.focusedMod()
		if (panel) {
			if (id === "CloseTab") return panel.window.close()
			if (isPageAction(id)) return
			window.activate()
		}
		const little = littleArcWindows.focusedLittleArc()
		if (little !== undefined) {
			if (id === "OpenInTab") return littleArcWindows.openLittleArcInWindow(little.id)
			if (id === "OpenLittleArcIn")
				return littleArcWindows.showLittleMove(little.id, little.move === null)
			if (id === "CopyUrl") return littleArcWindows.copyLittleArcUrl(little, "CopiedUrl")
			if (id === "CopyMarkdownUrl")
				return littleArcWindows.copyLittleArcUrl(little, "CopiedMarkdownUrl")
			if (isPageAction(id))
				return runPageAction(little.view.page, id, () => little.window.close(), little.owner)
			window.show()
			window.focus()
		} else if (Overlay.guards.Peek(overlays.current()) && isPageAction(id)) {
			const peek = peekCard.current()
			if (peek !== null) return runPageAction(peek.view.page, id, overlays.close, peek.owner)
		}
		runAction(id, reopenable)
	}

	const shortcuts = makeShortcuts({
		cell,
		initial: savedBindings,
		save: saveKeyBindings,
		unsupported,
		now: () => clock.currentTimeMillisUnsafe(),
		runFork,
		window: () => window,
		littleWindows: () => [...littleArcs.values()].map((little) => little.window),
		modWindows: () => [...modWindows.values()].map((panel) => panel.window),
		selectTabAt,
		selectProfileAt,
		focusPaneAt: (index) => splitView.focusPaneAt(index),
		splitShown: () => splitView.shown() !== undefined,
		undoCloseArmed: tabStore.sidebarUndoArmed,
		undoClose: tabStore.undoSidebarClose,
		openInLittleArc: () => {
			const url = active()?.url()
			if (!current().private && url && /^https?:/.test(url)) littleArcWindows.openLittleArc(url)
		},
		runAction: (id) => runUserAction(id, "Ui", true),
		switcherOpen: () => switcher.isOpen(),
		askingAgain: (keys) => toasts.current()?.kind === "PressAgain" && toasts.current()?.keys === keys,
		hideToast: () => toasts.hide(),
		offerAgain: (keys, title) => {
			window.offerShortcut(keys, TOAST_MS)
			toasts.show("PressAgain", { keys, title })
		},
	})
	shortcuts.mainKeys()

	chrome.registerHooks({
		recording: shortcuts.stopRecording,
	})

	tabStore.registerHooks({
		shortcutPressing: shortcuts.pressing,
		shortcutMainKeys: shortcuts.mainKeys,
		shortcutCurrent: shortcuts.current,
	})

	secondaryWindows.registerHooks({
		shortcutsFor: shortcuts.shortcutsFor,
	})

	stateProjection.registerHooks({
		keyBindings: shortcuts.current,
		recordingShortcut: shortcuts.recording,
		bindContextKeys: shortcuts.bindContextKeys,
	})

	const commands = {
		...secondaryWindows.commands,
		...linkRouting.commands,
		// A page opened from the History sheet takes its place.
		OpenTab: (openCommand) => {
			overlays.closeIfShowing("History")
			linkRouting.commands.OpenTab(openCommand)
		},
		...shortcuts.commands,
		RunAction: ({ id }) => runUserAction(id, "Ui", true),
		SetUsageSharing: ({ enabled }) => {
			telemetry.setEnabled(enabled)
			publish()
		},
		OpenUpdatedCardRow: ({ row }) => {
			const card = prefs().updatedCard
			if (card === null) return
			linkRouting.openInput(updatedCardUrl(row, card))
			if (row === "Star") changeLayout({ starAsked: true })
		},
	} satisfies FeatureCommands
	return { commands, runUserAction, shortcuts }
})

export class CommandDispatcher extends Context.Service<CommandDispatcher>()(
	"bark/browser/CommandDispatcher",
	{
		make: Effect.gen(function* () {
			const navigation = yield* NavigationCommands
			const app = yield* ApplicationCommands
			const site = yield* SiteControls
			const imports = yield* BrowserImports
			const extensions = yield* ExtensionsAndMods
			const history = yield* BrowserHistory
			const agentControl = yield* AgentControl
			const haptics = yield* Haptics

			const actions = {
				...navigation.actions,
				...app.actions,
				...site.actions,
				ImportFromArc: imports.openArcImport,
				ImportBookmarks: imports.openChromiumImport,
				ToggleAgentControl: agentControl.toggle,
				NewPullRequestsFolder: extensions.newPullRequestsFolder,
				PlayIntro: () => imports.playIntro(false),
				ShowOnboarding: () => imports.playIntro(true),
			} satisfies ActionHandlers
			const { commands, runUserAction, shortcuts } = yield* bindActions(
				actions,
				navigation.runPageAction,
			)

			const handlers = {
				...app.commands,
				...navigation.commands,
				...site.commands,
				...extensions.commands,
				...commands,
				...history.commands,
				...imports.commands,
				PlayHaptic: ({ pattern }) => haptics.play(pattern),
				StopAgents: agentControl.notifyStopAgents,
			} satisfies CommandHandlers<ShellCommand["_tag"]>
			return {
				shortcuts,
				guardDownloads: app.guardDownloads,
				guardPages: app.guardPages,
				requestQuit: app.requestQuit,
				run: (command: ShellCommand) => ShellCommand.match(command, handlers),
				runUserAction,
			}
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
