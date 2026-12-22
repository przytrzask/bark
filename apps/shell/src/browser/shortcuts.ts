/**
 * The keyboard as the browser has it: the user's shortcuts (Settings ▸ Shortcuts), each window's keys made
 * from them, who gets a key first while a page has the keyboard (Use Both, `use-both.ts`), and listening
 * for an action's new keys. The shortcuts and the action listened for are in cells, so changing them sends
 * the UI the state.
 */
import type { HostWindow, WindowOptions, WindowShortcut } from "@bark/engine"
import {
	type ActionId,
	actionOf,
	actionOnKeys,
	actionSupported,
	boundShortcuts,
	type HostFeature,
	type KeyBindings,
	MAX_SPLIT_TABS,
	NO_KEY_BINDINGS,
	resetShortcut,
	unbindableReason,
	withPriority,
	withShortcut,
} from "@bark/protocol"
import { Effect, type Fiber } from "effect"
import { NO_PRESSES, pageKept, pageLeft, pressedToPage, USE_BOTH_ANSWER_MS } from "../use-both.ts"
import type { Cell } from "./cell.ts"
import type { CommandHandlers } from "./commands.ts"

// Menu actions may target a Little Arc even when its page keeps the corresponding keystroke.
const littleArcShortcuts: ReadonlySet<ActionId> = new Set([
	"OpenInTab",
	"OpenLittleArcIn",
	"CloseTab",
	"Reload",
	"CopyUrl",
	"GoBack",
	"GoForward",
	"ZoomIn",
	"ZoomOut",
	"ActualSize",
])

export interface ShortcutsOptions {
	readonly cell: <A>(initial: A) => Cell<A>
	readonly initial: KeyBindings
	/** Writes the user's shortcuts, as they changed. */
	readonly save: (next: KeyBindings) => void
	/** What the window host cannot do, whose actions take no keys. */
	readonly unsupported: ReadonlyArray<HostFeature>
	readonly now: () => number
	readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>
	/** The main window. */
	readonly window: () => HostWindow
	/** The Little Arcs' and the mods' windows. */
	readonly littleWindows: () => Iterable<HostWindow>
	readonly modWindows: () => Iterable<HostWindow>
	/** ⌘1 to ⌘9: the tab at that place, the last for ⌘9. */
	readonly selectTabAt: (index: number) => void
	/** ⌃1 to ⌃9: the profile at that place. */
	readonly selectProfileAt: (index: number) => void
	/** ⌃⇧1 to ⌃⇧4: the split's pane at that place. */
	readonly focusPaneAt: (index: number) => void
	/** Whether ⌘Z brings back the tabs just closed from the sidebar. */
	readonly undoCloseArmed: () => boolean
	readonly undoClose: () => void
	/** Whether a split is on screen. */
	readonly splitShown: () => boolean
	/** ⌃⌥⌘N: the page on screen in a Little Arc. */
	readonly openInLittleArc: () => void
	readonly runAction: (id: ActionId) => void
	/** Whether the tab switcher is open, which takes ⌃` while it is. */
	readonly switcherOpen: () => boolean
	/** The toast now asks for `keys` to be pressed again. */
	readonly askingAgain: (keys: string) => boolean
	readonly hideToast: () => void
	/** Offers the press again: "Press ⌘W again to Close Tab". */
	readonly offerAgain: (keys: string, title: string) => void
}

export const makeShortcuts = (options: ShortcutsOptions) => {
	/** The user's shortcuts (Settings ▸ Shortcuts): what they changed of Bark's. */
	const bindings = options.cell(options.initial)
	/** The action whose new keys Settings ▸ Shortcuts listens for (`RecordShortcut`), or `null`. */
	const recording = options.cell<ActionId | null>(null)
	// Window hosts only match keys. Bark decides what each window can do and handles the action.
	let ready = false
	/**
	 * Whether a split is on screen, so the window takes the keys that act on its panes (⌃⇧1 to ⌃⇧4, Close
	 * Split View Pane's ⌃⇧−). With none they reach the page, whose own they may be (a spreadsheet's number
	 * formats, an editor's Go Forward).
	 */
	let splitKeysBound = false
	/** ⌘Z is Bark's only after a close in the sidebar (`sidebar-undo.ts`): otherwise it is Edit ▸ Undo's. */
	let undoCloseBound = false
	/** The keys of the shortcut running now, while it runs: the tab switcher stays only while ⌃ is held. */
	let pressing: string | null = null
	/** What Use Both remembers between presses (`use-both.ts`). */
	let presses = NO_PRESSES

	/**
	 * A Use Both press went to the page in `target`. If it has not come back by `USE_BOTH_ANSWER_MS`, the page
	 * kept it: the next press while the toast shows is Bark's ("Press ⌘W again to Close Tab").
	 */
	const pressedForPage = (target: HostWindow, keys: string) => {
		const at = options.now()
		presses = pressedToPage(presses, keys, at)
		options.runFork(
			Effect.sleep(USE_BOTH_ANSWER_MS).pipe(
				Effect.andThen(
					Effect.sync(() => {
						const answer = pageKept(presses, keys, at)
						presses = answer.presses
						const id = actionOnKeys(keys, bindings.get())
						if (!answer.kept || id === undefined || target.isDestroyed()) return
						// A press reaches the page only while it has the keyboard, so an overlay that left it there
						// (a site's prompt, Peek, the find bar after a click into the page) still has the next
						// press offered. The toast says so with nothing over the page; under an overlay, which
						// takes the toast's view, the offer stands without it. A press kept in a Little Arc stays
						// the page's.
						if (target !== options.window()) return
						options.offerAgain(keys, actionOf(id).title.replace(/…$/, ""))
					}),
				),
			),
		)
	}

	/**
	 * The window's shortcuts, by their keys: the user's (`bindings`), each with who gets it first while a
	 * page has the keyboard, and in the main window the numbered keys, which are always Bark's.
	 */
	const shortcutsFor = (role: WindowOptions["role"]) => {
		const keys = new Map<string, WindowShortcut>()
		const bind = (key: string, priority: WindowShortcut["priority"], run: () => void) =>
			keys.set(key, {
				priority,
				toPage: (target) => pressedForPage(target, key),
				run: () => {
					// A Use Both press the page handed back, or the one offered after it kept the last.
					presses = pageLeft(presses, key)
					if (!ready) return
					pressing = key
					try {
						run()
					} finally {
						pressing = null
					}
					// The press the toast asked for is done: it no longer says to press again.
					if (options.askingAgain(key)) options.hideToast()
				},
			})
		if (role === "main") {
			for (let n = 1; n <= 9; n++) {
				bind("⌘" + n, "Always", () => options.selectTabAt(n === 9 ? -1 : n - 1))
				bind("⌃" + n, "Always", () => options.selectProfileAt(n - 1))
			}
			// A split's panes, only while one is on screen: otherwise the keys are the page's.
			if (splitKeysBound)
				for (let n = 1; n <= MAX_SPLIT_TABS; n++)
					bind("⌃⇧" + n, "PreferBark", () => options.focusPaneAt(n - 1))
			bind("⌃⌥⌘N", "PreferBark", options.openInLittleArc)
			// The page's first, so what was typed there is undone before a tab comes back.
			if (undoCloseBound) bind("⌘Z", "PreferWebsites", options.undoClose)
		}
		for (const { id, keys: key, priority } of boundShortcuts(bindings.get())) {
			if (!actionSupported(id, { unsupported: options.unsupported })) continue
			if (role === "mod" && id !== "CloseTab") continue
			if (role === "little" && !littleArcShortcuts.has(id)) continue
			if (id === "CloseSplitPane" && !splitKeysBound) continue
			bind(key, priority, () => options.runAction(id))
		}
		// While the switcher is open, the key above Tab steps it back, as in macOS's ⌘⇥ switcher and Arc's.
		// Otherwise it stays the page's: ⌃` opens VS Code for the Web's terminal.
		if (role === "main" && options.switcherOpen())
			bind("⌃`", "Always", () => options.runAction("RecentTabBackward"))
		return keys
	}

	/** The main window's keys again: ⌃` is Bark's only while the switcher is open. */
	const mainKeys = () => options.window().setShortcuts(shortcutsFor("main"))

	/** Every window of Bark's takes the user's shortcuts from now on. */
	const refresh = () => {
		mainKeys()
		for (const window of options.littleWindows()) window.setShortcuts(shortcutsFor("little"))
		for (const window of options.modWindows()) window.setShortcuts(shortcutsFor("mod"))
	}

	/** Keeps and applies the user's shortcuts. */
	const change = (next: KeyBindings) => {
		bindings.set(next)
		options.save(next)
		refresh()
	}

	const record = (id: ActionId | null) => {
		if (recording.get() === id) return
		recording.set(id)
		options.window().recordKeys(id !== null)
	}
	const stopRecording = () => record(null)

	/**
	 * Keys pressed while listening: Escape stops, Delete leaves the action without keys, and keys that can be
	 * a shortcut become the action's.
	 */
	const recorded = (keys: string) => {
		const id = recording.get()
		if (id === null) return
		if (keys === "⎋") return stopRecording()
		if (keys !== "⌫" && unbindableReason(keys) !== null) return
		stopRecording()
		change(withShortcut(bindings.get(), id, keys === "⌫" ? null : keys))
	}

	/**
	 * The main window takes the keys that only sometimes are Bark's (a split's, the sidebar's ⌘Z) as they
	 * become so, and gives them back after.
	 */
	const bindContextKeys = () => {
		const split = options.splitShown()
		const undo = options.undoCloseArmed()
		if (split === splitKeysBound && undo === undoCloseBound) return
		splitKeysBound = split
		undoCloseBound = undo
		mainKeys()
	}

	const commands: CommandHandlers<
		"SetShortcut" | "SetShortcutPriority" | "ResetShortcut" | "RecordShortcut"
	> = {
		SetShortcut: ({ id, keys }) => {
			if (keys === null || unbindableReason(keys) === null)
				change(withShortcut(bindings.get(), id, keys))
		},
		SetShortcutPriority: ({ id, priority }) => change(withPriority(bindings.get(), id, priority)),
		ResetShortcut: ({ id }) => {
			// Reset while listening for the keys being reset: they are Bark's again, and nothing listens.
			if (id === null || id === recording.get()) stopRecording()
			change(id === null ? NO_KEY_BINDINGS : resetShortcut(bindings.get(), id))
		},
		RecordShortcut: ({ id }) => record(id),
	}

	return {
		/** The user's shortcuts, as the state shows them. */
		current: bindings.get,
		/** The action listened for, as the state shows it. */
		recording: recording.get,
		/** The keys of the shortcut running now. */
		pressing: () => pressing,
		/** From now on the windows' shortcuts run: the browser is ready for them. */
		ready: () => {
			ready = true
		},
		shortcutsFor,
		mainKeys,
		refresh,
		stopRecording,
		recorded,
		bindContextKeys,
		commands,
	}
}
