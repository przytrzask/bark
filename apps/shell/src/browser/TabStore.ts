/**
 * Tab domain store: owns every profile's `OpenTab`s, page-to-tab indexing, selection, splits, groups,
 * pinned folders, shared Favorites, tab drag/rename/switcher state, view reconciliation, sidebar geometry,
 * tab persistence, and profile-switching orchestration.
 */
import { shownIdsOf } from "@bark/browser-state"
import { findFolder, parentOf, tabsOf as pinnedTabsOf } from "@bark/browser-state/pinned"
import { placeInZone } from "@bark/browser-state/tabs"
import type { EngineName, Page, PageId, View } from "@bark/engine"
import { Desktop } from "@bark/engine/desktop"
import {
	type FolderId,
	type KeyBindings,
	type LinkPreview,
	NO_KEY_BINDINGS,
	Overlay,
	profileStep,
	type Rect,
	shortcutOf,
	TAB_NAME_MAX,
	TabId,
	type TabZone,
} from "@bark/protocol"
import { Context, Effect, Layer } from "effect"
import {
	historyOf,
	live,
	type OpenTab,
	type Profile,
	type SleepingTab,
	thaw,
	titleOf,
	urlOf,
} from "../browser-model.ts"
import { makeFloatingSidebar } from "../floating-sidebar.ts"
import { peekBounds, squarePage } from "../layout.ts"
import { exitPageFullScreen } from "../media.ts"
import { recentTabs, TAB_SWITCHER_SHOW_MS } from "../recent-tabs.ts"
import { makeTabPersistence } from "../tab-persistence.ts"
import { makeTimer } from "../timers.ts"
import { makeViewReconciler } from "../view-reconciler.ts"
import { AgentControl } from "./AgentControl.ts"
import { BrowserPrefs } from "./BrowserPrefs.ts"
import { BrowserRuntime } from "./BrowserRuntime.ts"
import { makeGroups } from "./groups.ts"
import { makePinnedFolders } from "./pinned-folders.ts"
import { ProfileRegistry } from "./ProfileRegistry.ts"
import { makeSidebar } from "./sidebar.ts"
import { makeSplitView } from "./split-view.ts"
import { makeSwitcher } from "./switcher.ts"
import { makeSidebarUndo } from "./sidebar-undo.ts"
import { makeTabMovement, type PressedChoice } from "./tab-movement.ts"
import { makeTabNavigation } from "./tab-navigation.ts"
import { WindowChrome } from "./WindowChrome.ts"

const SNAPSHOT_DEADLINE_MS = 1_000
const leavesPageFocused = Overlay.isAnyOf(["PermissionPrompt", "EnginePrompt", "SplitDrop"])

interface LeftPlace {
	readonly zone: TabZone
	readonly index: number
	readonly folder: FolderId | null
	readonly inFolder: number
}

interface OpenedBehind {
	readonly id: TabId
	readonly under: Profile
	readonly from: TabId | null
}

interface TabStoreHooks {
	readonly wake?: (open: OpenTab) => View
	readonly closePage?: (open: OpenTab) => void
	readonly closeAsking?: (id: TabId, reopenable: boolean) => void
	readonly switchPage?: (open: OpenTab, url: string, destination: EngineName, swapped?: () => void) => void
	readonly takeSnapshot?: (open: OpenTab) => Effect.Effect<void>
	readonly sampleEdge?: (open: OpenTab) => Effect.Effect<void>
	readonly onTabClosing?: (id: TabId) => void
	readonly onTabClosed?: (id: TabId) => void
	readonly noteTabSwitch?: (owner: Profile, id: TabId) => void
	readonly findTab?: () => TabId | null
	readonly dismissExtensionPopup?: () => void
	readonly extensionPopupView?: () => View | undefined
	readonly extensionPopupBounds?: () => Rect | undefined
	readonly peekView?: () => View | undefined
	readonly peekOpener?: () => TabId | undefined
	readonly sidePanelView?: (owner: Profile) => View | undefined
	readonly clearLinkHover?: (match?: {
		readonly kind: "all" | "tab" | "other"
		readonly id?: TabId
	}) => void
	readonly linkHoverShown?: () => boolean
	readonly hasLinkHover?: () => boolean
	readonly linkPreviewShown?: () => LinkPreview | null
	readonly onHidePage?: (id: TabId, contents: Page) => void
	readonly onShowPage?: (id: TabId, page: Page) => void
	readonly leavingProfile?: (run: () => void) => void
	readonly syncPrompt?: () => void
	readonly shortcutPressing?: () => string | null
	readonly shortcutMainKeys?: () => void
	readonly shortcutCurrent?: () => KeyBindings
}

interface MutableTabHooks {
	wake?: (open: OpenTab) => View
	closePage: (open: OpenTab) => void
	closeAsking: (id: TabId, reopenable: boolean) => void
	switchPage: (open: OpenTab, url: string, destination: EngineName, swapped?: () => void) => void
	takeSnapshot: (open: OpenTab) => Effect.Effect<void>
	sampleEdge: (open: OpenTab) => Effect.Effect<void>
	onTabClosing: (id: TabId) => void
	onTabClosed: (id: TabId) => void
	noteTabSwitch: (owner: Profile, id: TabId) => void
	findTab: () => TabId | null
	dismissExtensionPopup: () => void
	extensionPopupView: () => View | undefined
	extensionPopupBounds: () => Rect | undefined
	peekView: () => View | undefined
	peekOpener: () => TabId | undefined
	sidePanelView: (owner: Profile) => View | undefined
	clearLinkHover: (match?: { readonly kind: "all" | "tab" | "other"; readonly id?: TabId }) => void
	linkHoverShown: () => boolean
	hasLinkHover: () => boolean
	linkPreviewShown: () => LinkPreview | null
	onHidePage: (id: TabId, contents: Page) => void
	onShowPage: (id: TabId, page: Page) => void
	leavingProfile: (run: () => void) => void
	syncPrompt: () => void
	shortcutPressing: () => string | null
	shortcutMainKeys: () => void
	shortcutCurrent: () => KeyBindings
}

export class TabStore extends Context.Service<TabStore>()("bark/browser/TabStore", {
	make: Effect.gen(function* () {
		const agent = yield* AgentControl
		const runtime = yield* BrowserRuntime
		const browserPrefs = yield* BrowserPrefs
		const chrome = yield* WindowChrome
		const profileRegistry = yield* ProfileRegistry
		const desktop = yield* Desktop

		const { routes, tabEngines, clock, launchedAt, runFork, tearingDown, cell, publish } = runtime
		const { allowUnified, layoutPrefs, prefs, saveLayout, changeLayout, buttonsVisible, resolve } =
			browserPrefs
		const { window, ui, overlayView, snapshots, toasts, overlays, openedSettingsPage } = chrome
		const { profiles, current, saveProfiles, showProfile } = profileRegistry

		const tabs = new Map<TabId, OpenTab>()
		const tabOfContents = new Map<PageId, TabId>()
		const sessionTabs = new Set<TabId>()
		const departing = new Set<TabId>()
		const leftPlaces = new Map<TabId, LeftPlace>()
		const openers = new Map<TabId, TabId>()
		const windowOpeners = new Map<number, TabId>()

		let lastTabId = 0
		let openedBehind: OpenedBehind | null = null
		let renamingTab: TabId | null = null
		const sidebarUndo = makeSidebarUndo()
		let draggedFrom: Profile | null = null
		let draggedTab: TabId | null = null
		let pressedChoice: PressedChoice | null = null

		const hooks: MutableTabHooks = {
			closePage: () => {},
			closeAsking: (id, reopenable) => close(id, reopenable),
			switchPage: () => {},
			takeSnapshot: () => Effect.void,
			sampleEdge: () => Effect.void,
			onTabClosing: () => {},
			onTabClosed: () => {},
			noteTabSwitch: () => {},
			findTab: () => null,
			dismissExtensionPopup: () => {},
			extensionPopupView: () => undefined,
			extensionPopupBounds: () => undefined,
			peekView: () => undefined,
			peekOpener: () => undefined,
			sidePanelView: () => undefined,
			clearLinkHover: () => {},
			linkHoverShown: () => false,
			hasLinkHover: () => false,
			linkPreviewShown: () => null,
			onHidePage: () => {},
			onShowPage: () => {},
			leavingProfile: (run) => run(),
			syncPrompt: () => {},
			shortcutPressing: () => null,
			shortcutMainKeys: () => {},
			shortcutCurrent: () => NO_KEY_BINDINGS,
		}

		const REQUIRED_HOOKS: ReadonlyArray<keyof TabStoreHooks> = [
			"wake",
			"closePage",
			"closeAsking",
			"switchPage",
			"takeSnapshot",
			"sampleEdge",
			"onTabClosing",
			"onTabClosed",
			"noteTabSwitch",
			"findTab",
			"dismissExtensionPopup",
			"extensionPopupView",
			"extensionPopupBounds",
			"peekView",
			"peekOpener",
			"sidePanelView",
			"clearLinkHover",
			"linkHoverShown",
			"hasLinkHover",
			"linkPreviewShown",
			"onHidePage",
			"onShowPage",
			"leavingProfile",
			"syncPrompt",
			"shortcutPressing",
			"shortcutMainKeys",
			"shortcutCurrent",
		]
		const registered = new Set<string>()
		const registerHooks = (next: TabStoreHooks) => {
			for (const [key, value] of Object.entries(next)) if (value !== undefined) registered.add(key)
			if (next.wake) hooks.wake = next.wake
			if (next.closePage) hooks.closePage = next.closePage
			if (next.closeAsking) hooks.closeAsking = next.closeAsking
			if (next.switchPage) hooks.switchPage = next.switchPage
			if (next.takeSnapshot) hooks.takeSnapshot = next.takeSnapshot
			if (next.sampleEdge) hooks.sampleEdge = next.sampleEdge
			if (next.onTabClosing) hooks.onTabClosing = next.onTabClosing
			if (next.onTabClosed) hooks.onTabClosed = next.onTabClosed
			if (next.noteTabSwitch) hooks.noteTabSwitch = next.noteTabSwitch
			if (next.findTab) hooks.findTab = next.findTab
			if (next.dismissExtensionPopup) hooks.dismissExtensionPopup = next.dismissExtensionPopup
			if (next.extensionPopupView) hooks.extensionPopupView = next.extensionPopupView
			if (next.extensionPopupBounds) hooks.extensionPopupBounds = next.extensionPopupBounds
			if (next.peekView) hooks.peekView = next.peekView
			if (next.peekOpener) hooks.peekOpener = next.peekOpener
			if (next.sidePanelView) hooks.sidePanelView = next.sidePanelView
			if (next.clearLinkHover) hooks.clearLinkHover = next.clearLinkHover
			if (next.linkHoverShown) hooks.linkHoverShown = next.linkHoverShown
			if (next.hasLinkHover) hooks.hasLinkHover = next.hasLinkHover
			if (next.linkPreviewShown) hooks.linkPreviewShown = next.linkPreviewShown
			if (next.onHidePage) hooks.onHidePage = next.onHidePage
			if (next.onShowPage) hooks.onShowPage = next.onShowPage
			if (next.leavingProfile) hooks.leavingProfile = next.leavingProfile
			if (next.syncPrompt) hooks.syncPrompt = next.syncPrompt
			if (next.shortcutPressing) hooks.shortcutPressing = next.shortcutPressing
			if (next.shortcutMainKeys) hooks.shortcutMainKeys = next.shortcutMainKeys
			if (next.shortcutCurrent) hooks.shortcutCurrent = next.shortcutCurrent
		}
		const verifyHooks = () => {
			const missing = REQUIRED_HOOKS.filter((name) => !registered.has(name))
			if (missing.length > 0) throw new Error(`TabStore missing required hooks: ${missing.join(", ")}`)
		}

		const wake = (open: OpenTab): View => {
			if (hooks.wake === undefined) throw new Error("PageLifecycle wake hook not registered")
			return hooks.wake(open)
		}

		const placeOf = (id: TabId) => tabs.get(id)?.profile.order.find((placed) => placed.id === id)
		const tabIdOf = (contents: Page) => tabOfContents.get(contents.id)
		const pageOf = (id: TabId) => {
			const open = tabs.get(id)
			return open === undefined ? undefined : live(open)
		}
		const ownerOf = (contents: Page) => {
			const id = tabIdOf(contents)
			return (id === undefined ? undefined : tabs.get(id)?.profile) ?? current()
		}
		const shownTab = () => {
			const cur = current()
			return cur.activeTabId === null ? undefined : tabs.get(cur.activeTabId)
		}
		const active = () => {
			const shown = shownTab()
			return shown === undefined ? undefined : live(shown)
		}
		const splitWith = (id: TabId) => tabs.get(id)?.profile.splits.find((split) => split.tabs.includes(id))
		const shownTabs = () =>
			shownIdsOf(current()).flatMap((id) => {
				const open = tabs.get(id)
				return open === undefined ? [] : [open]
			})
		const isShown = (id: TabId) => shownIdsOf(current()).includes(id)
		const shownOrder = (owner: Profile) =>
			departing.size === 0 ? owner.order : owner.order.filter((placed) => !departing.has(placed.id))

		const forgetDrag = () => {
			draggedFrom = null
			draggedTab = null
		}

		const forgetStaleBehind = () => {
			if (openedBehind === null) return
			const cur = current()
			if (
				openedBehind.under !== cur ||
				openedBehind.from !== cur.activeTabId ||
				!cur.order.some((placed) => placed.id === openedBehind?.id)
			)
				openedBehind = null
		}
		runtime.onBeforePublish(forgetStaleBehind)

		const tabsShown = (): ReadonlyArray<TabId> =>
			sharesFavorites()
				? [
						...sharedGrid().map((open) => open.id),
						...shownOrder(current()).flatMap(({ id, zone }) => (zone === "Favorite" ? [] : [id])),
					]
				: shownOrder(current()).map(({ id }) => id)

		/** The tab's page for an agent, woken first if the tab sleeps: an agent's tab is one in use. */
		const contentsOf = (id: TabId) => {
			const open = tabs.get(id)
			if (open === undefined) return undefined
			const page = live(open) ?? wake(open).page
			thaw(page)
			return page
		}

		const candidatesOf = (owner: Profile) =>
			owner.order.flatMap(({ id, zone }) => {
				const open = tabs.get(id)
				return open === undefined
					? []
					: [{ id, zone, awake: live(open) !== undefined, shownAt: open.shownAt }]
			})

		const keepsPlace = (id: TabId) => {
			const zone = placeOf(id)?.zone
			return zone === "Favorite" || zone === "Pinned"
		}

		const { goHome, settlePins, canGoBack, goBackIn, finishBack, cancelBack, goToPinnedPage } =
			makeTabNavigation({
				tabs,
				openers,
				current,
				placeOf,
				inSplit: (id) => splitWith(id) !== undefined,
				select: (id) => select(id),
				closeAsking: (id, reopenable) => hooks.closeAsking(id, reopenable),
				engineFor: tabEngines.forAddress,
				switchPage: (open, url, engine) => hooks.switchPage(open, url, engine),
				routes: Boolean(routes),
				changed: (owner) => tabPersistence.changed(owner),
			})

		const drivenOrOpenedByDriven = (contents: Page) => {
			let at: TabId | undefined = tabIdOf(contents) ?? windowOpeners.get(contents.id)
			for (let hops = 0; at !== undefined && hops < 10; hops++) {
				if (agent.isDriven(at)) return true
				at = openers.get(at)
			}
			return false
		}

		const keepRendering = (id: TabId, rendering: boolean) => {
			const open = tabs.get(id)
			if (open === undefined) return
			const view = open.view ?? (rendering ? wake(open) : null)
			if (view === null) return
			if (rendering) thaw(view.page)
			view.page.setBackgroundThrottling(!rendering)
		}

		const folderPreviewOrder = (id: FolderId): ReadonlyArray<TabId> | undefined => {
			const folder = findFolder(current().pinnedTree, id)
			if (folder === undefined || !folder.collapsed) return undefined
			const held = pinnedTabsOf(folder.children)
			if (held.length === 0) return undefined
			const shownAt = (tab: TabId) => tabs.get(tab)?.lastShown ?? 0
			return held.toSorted((a, b) => shownAt(b) - shownAt(a))
		}

		const openFolderPreview = (id: FolderId, anchor: Rect) => {
			if (overlays.current() !== null || !prefs().sidebarVisible) return
			const order = folderPreviewOrder(id)
			if (order !== undefined)
				overlays.open(Overlay.cases.FolderPreview.make({ folder: id, anchor, order }), false)
		}

		const settleFolderPreview = () => {
			const preview = overlays.current()
			if (!Overlay.guards.FolderPreview(preview)) return
			const order = folderPreviewOrder(preview.folder)
			if (order === undefined) return overlays.close()
			const same =
				order.length === preview.order.length && order.every((id, at) => preview.order[at] === id)
			if (!same) overlays.replace(Overlay.cases.FolderPreview.make({ ...preview, order }))
		}

		/** The tab groups (`browser/groups.ts`). */
		const groups = makeGroups({
			cell,
			tabs,
			profile: current,
			showTabs: () => views.showTabs(),
			changed: (owner) => tabPersistence.changed(owner),
			close: (tab, reopenable) => close(tab, reopenable),
		})

		/** Pinned tabs' folders (`browser/pinned-folders.ts`). */
		const pinnedFolders = makePinnedFolders({
			cell,
			profile: current,
			profiles,
			tabs,
			placeOf,
			splitWith,
			moveAcross: (ids, target, land, placed) => moveAcross(ids, target, land, placed),
			saveProfiles,
			close: (id, reopenable) => close(id, reopenable),
			focusSidebar: () => ui.page.focus(),
			publish,
		})

		/** Each profile's tabs and closed tabs, written as they change and read back at launch. */
		const tabPersistence = yield* makeTabPersistence({
			profiles,
			tabs,
			tearingDown,
			groupOf: groups.groupOf,
			groups: groups.all,
			setGroups: groups.set,
			addTab: (owner, zone, page, index) => addTab(owner, zone, page, index),
			snapshots,
			trackSave: (effect) => void runtime.save(effect),
		})

		/** The tab switcher, ⌃⇥ (`browser/switcher.ts`). */
		const switcher = makeSwitcher({
			timer: yield* makeTimer,
			showAfterMs: TAB_SWITCHER_SHOW_MS,
			held: () => hooks.shortcutPressing()?.startsWith("⌃") === true,
			cards: () => {
				const cur = current()
				return recentTabs(
					shownOrder(cur).map((placed) => {
						const split = splitWith(placed.id)?.id
						return {
							id: placed.id,
							lastShown: sessionTabs.has(placed.id)
								? tabs.get(placed.id)?.lastShown
								: undefined,
							...(split !== undefined && { split }),
						}
					}),
					cur.activeTabId,
					launchedAt,
				)
			},
			select: (id) => select(id),
			hasTab: (id) => tabs.has(id),
			overlay: () => overlays.current(),
			setOverlay: (next) => overlays.replace(next),
			openOverlay: (next) => overlays.open(next),
			closeOverlay: () => overlays.close(),
			keysChanged: () => hooks.shortcutMainKeys(),
		})

		const floatingSidebar = makeFloatingSidebar({
			window,
			desktop,
			sidebarWidth: () => prefs().sidebarWidth,
			docked: () => prefs().sidebarVisible,
			pageFullScreen: () => chrome.fullScreenTab() !== null,
			closing: tearingDown,
			publish,
			whole: () => [
				...[hooks.extensionPopupBounds()].filter((bounds) => bounds !== undefined),
				...(hooks.peekView() === undefined ? [] : [peekPlace()]),
			],
		})

		const views = makeViewReconciler(
			window,
			ui,
			overlayView,
			() => {
				const cur = current()
				const preview = hooks.linkHoverShown()
				const overlay = overlays.current()
				return {
					shown: shownTabs(),
					active: cur.activeTabId,
					split: cur.activeTabId === null ? undefined : splitWith(cur.activeTabId),
					fullScreen: chrome.fullScreenTab(),
					driving: agent.current().driving.flatMap((id) => tabs.get(id) ?? []),
					sidePanel: hooks.sidePanelView(cur),
					peek: hooks.peekView(),
					popup: hooks.extensionPopupView(),
					overlayShown:
						overlays.current() !== null ||
						overlays.exiting() ||
						(!desktop.nativeToasts &&
							(overlays.fits() === "Toast" || (overlays.fits() === "LinkPreview" && preview))),
					overlayFits: overlays.fits(),
					linkPreview: hooks.linkPreviewShown,
					splitDrop: Overlay.guards.SplitDrop(overlay) ? overlay : undefined,
					findTab: hooks.findTab(),
					cornerToast: toasts.inCorner(),
					left: sidebar.left(),
					addressBar: prefs().addressBar,
					square: squarePage(window.isFullScreen(), prefs().sidebarVisible),
				}
			},
			{
				hide: (tab) => hide(tab),
				show: (tab) => {
					const view = tab.view ?? wake(tab)
					thaw(view.page)
					tab.lastShown = tab.shownAt = clock.currentTimeMillisUnsafe()
					tab.unseen = false
					tab.refusedAt = null
					sessionTabs.add(tab.id)
					tabPersistence.changed(tab.profile)
					hooks.onShowPage(tab.id, view.page)
				},
				publish,
				closing: tearingDown,
			},
		)

		const peekPlace = () => {
			const { width, height } = window.contentSize()
			return peekBounds(views.geometry(width, height).page).page
		}

		const layout = () => {
			views.layout()
			floatingSidebar.resized()
		}

		const sidebar = makeSidebar({
			prefs: layoutPrefs,
			changeLayout,
			saveLayout,
			allowUnified,
			isFullScreen: () => window.isFullScreen(),
			placeButtons: () => window.setButtonsVisible(buttonsVisible()),
			layout,
			slide: () => views.slide(),
			settled: () => {
				if (hooks.hasLinkHover()) overlays.fitIdle()
			},
			prefersReducedMotion: () => desktop.prefersReducedMotion(),
			animate: desktop.animateSidebar,
			runFork: (effect) => runFork(effect),
			closeFolderPreview: () => overlays.closeIfShowing("FolderPreview"),
			dockFloating: () => floatingSidebar.dock(),
			overlayOpen: () => overlays.current() !== null,
			showTip: () => {
				const keys = shortcutOf("ToggleSidebar", hooks.shortcutCurrent())
				toasts.show("HidSidebar", keys === null ? {} : { keys })
			},
			sampleShown: () => void runFork(Effect.forEach(shownTabs(), hooks.sampleEdge, { discard: true })),
			tearingDown,
		})

		const splitView = makeSplitView({
			profile: current,
			profiles,
			tabs,
			tabIdOf: ({ page }) => tabIdOf(page),
			tearingDown,
			now: () => clock.currentTimeMillisUnsafe(),
			overlays,
			fullScreenTab: () => chrome.fullScreenTab(),
			isShown,
			placeOf,
			splitWith,
			sidebarVisible: () => prefs().sidebarVisible,
			pageBounds: () => {
				const { width, height } = window.contentSize()
				return views.geometry(width, height).page
			},
			select: (id) => select(id),
			focusPane: (id) => focusPane(id),
			closeAsking: (id, reopenable) => hooks.closeAsking(id, reopenable),
			openTab: (owner, url, activate, zone) => openTab(owner, url, activate, zone),
			addTab: (owner, zone, url) => addTab(owner, zone, { url }),
			openedSettingsPage,
			resolve,
			forgetDrag,
			showTabs: () => views.showTabs(),
			layout,
			runFork,
			publish,
		})

		const addTab = (
			owner: Profile,
			zone: TabZone,
			page: SleepingTab,
			index = zone === "Today" ? 0 : Infinity,
			shared?: OpenTab["shared"],
		): OpenTab => {
			lastTabId += 1
			const id = TabId.make(String(lastTabId))
			const open: OpenTab = {
				id,
				profile: owner,
				...(shared !== undefined && { shared }),
				engine: tabEngines.forAddress(owner, page.url),
				switching: null,
				signInSource: null,
				view: null,
				contents: null,
				watcher: null,
				url: page.url,
				title: page.title ?? "",
				favicon: page.favicon ?? null,
				name: zone === "Today" ? null : (page.name ?? null),
				pin: zone === "Today" ? null : (page.pin ?? null),
				homing: false,
				homeUntil: 0,
				history: null,
				committed: null,
				visited: null,
				lastShown: clock.currentTimeMillisUnsafe(),
				unseen: false,
				shownAt: null,
				refusedAt: null,
				heardAt: null,
				media: null,
				mediaAt: 0,
				frameMedia: new Map(),
				problem: null,
				waking: null,
				color: null,
			}
			tabs.set(id, open)
			owner.dispatch({ _tag: "Insert", id, zone, index })
			return open
		}

		const openTab = (
			owner: Profile,
			url: string,
			activate: boolean,
			zone: TabZone,
			target?: EngineName,
		): OpenTab => {
			const open = addTab(owner, zone, { url })
			if (target !== undefined) open.engine = target
			sessionTabs.add(open.id)
			if (activate || (owner.activeTabId === null && owner === current())) select(open.id)
			else {
				if (owner.activeTabId === null) owner.dispatch({ _tag: "Select", id: open.id })
				wake(open)
				publish()
			}
			return open
		}

		const openLink = (owner: Profile, url: string, activate: boolean): OpenTab => {
			const open = openTab(owner, url, activate, "Today")
			const from = owner.activeTabId
			if (!activate && owner === current() && from !== null && from !== open.id) {
				openedBehind = { id: open.id, under: owner, from }
				publish()
			}
			return open
		}

		const addSleepingTab = (owner: Profile, zone: TabZone, page: SleepingTab, index?: number): TabId => {
			const open = addTab(owner, zone, page, index)
			if (owner.activeTabId === null && owner === current()) select(open.id)
			else {
				if (owner.activeTabId === null) owner.dispatch({ _tag: "Select", id: open.id })
				publish()
			}
			return open.id
		}

		const reopen = (cur: Profile, closed: Profile["closed"][number]): TabId => {
			const open = addTab(cur, closed.zone, closed)
			open.history = closed.history
			cur.dispatch({ _tag: "Reopen", id: open.id, closed })
			return open.id
		}

		const reopenClosedTab = () => {
			const cur = current()
			const closed = cur.closed.at(-1)
			if (closed !== undefined) select(reopen(cur, closed))
		}

		/** ⌘Z: the tabs last closed from the sidebar come back, the one closed last on screen. */
		const undoSidebarClose = () => {
			const cur = current()
			const [first] = sidebarUndo.take(cur).map((closed) => reopen(cur, closed))
			if (first !== undefined) select(first)
		}

		/**
		 * Whether ⌘Z is `undoSidebarClose`'s now. Not while a rename or an overlay has a field whose own undo
		 * it is; opening the palette takes the keyboard from the sidebar for good.
		 */
		const sidebarUndoArmed = () => {
			const over = overlays.current()
			if (Overlay.guards.Palette(over)) sidebarUndo.leave()
			if (over !== null && !leavesPageFocused(over)) return false
			if (renamingTab !== null || pinnedFolders.renaming() !== null) return false
			return sidebarUndo.armed(current())
		}

		const selectShown = (id: TabId) =>
			tabs.get(id)?.profile === current() ? select(id) : openSharedFavorite(id)

		const renameTabLater = (id: TabId) => {
			if (placeOf(id)?.zone === "Today") return
			renamingTab = id
			ui.page.focus()
			publish()
		}

		const renameTab = (id: TabId, name: string) => {
			if (renamingTab === id) renamingTab = null
			const open = tabs.get(id)
			if (open === undefined || placeOf(id)?.zone === "Today") return publish()
			const trimmed = name.trim().slice(0, TAB_NAME_MAX)
			open.name = trimmed === "" || trimmed === titleOf(open) ? null : trimmed
			tabPersistence.changed(open.profile)
			publish()
		}

		const selectTab = (id: TabId, pressed: boolean) => {
			const cur = current()
			const replaced = cur.activeTabId
			const same = tabs.get(id)?.profile === cur
			select(id)
			pressedChoice =
				pressed && same && replaced !== null && replaced !== id ? { id, shown: id, replaced } : null
		}

		const beginTabDrag = (id: TabId) => {
			const cur = current()
			draggedFrom = tabs.get(id)?.profile ?? null
			draggedTab = id
			const choice = pressedChoice
			pressedChoice = null
			if (choice?.id === id && cur.activeTabId === choice.shown && tabs.has(choice.replaced)) {
				select(choice.replaced)
				choice.undo?.()
			}
			const shown = shownIdsOf(cur)
			const anchor = shown[0]
			if (overlays.current() !== null || chrome.fullScreenTab() !== null || anchor === undefined) return
			if (tabs.get(id)?.profile !== cur || (shown.length === 1 && anchor === id)) return
			if (placeOf(id)?.zone === "Favorite" || placeOf(anchor)?.zone === "Favorite") return
			overlays.open(Overlay.cases.SplitDrop.make({ tab: id, target: null }), false)
		}

		const select = (id: TabId) => {
			const next = tabs.get(id)
			if (next === undefined) return
			pressedChoice = null
			if (hooks.findTab() !== id) overlays.closeIfShowing("Find")
			if (current().activeTabId !== id) hooks.dismissExtensionPopup()
			overlays.closeIfShowing("Peek")
			hooks.clearLinkHover({ kind: "other", id })
			const currentFull = chrome.fullScreenTab()
			const full = currentFull === null || currentFull === id ? undefined : tabs.get(currentFull)
			const fullContents = full === undefined ? undefined : live(full)
			if (fullContents !== undefined) void runFork(exitPageFullScreen(fullContents))
			if (current() !== next.profile) showProfile(next.profile)
			const cur = current()
			if (cur.activeTabId !== id) hooks.noteTabSwitch(cur, id)
			cur.dispatch({ _tag: "Select", id })
			views.showTabs()
			const view = next.view ?? wake(next)
			cur.session.extensions.tabSelected(view.page)
			const over = overlays.current()
			if (over === null || leavesPageFocused(over)) view.page.focus()
			hooks.syncPrompt()
			publish()
		}

		const focusPane = (id: TabId) => {
			const cur = current()
			if (tearingDown() || cur.activeTabId === id || !isShown(id)) return
			const open = tabs.get(id)
			const contents = open === undefined ? undefined : live(open)
			if (open === undefined || contents === undefined) return
			if (hooks.findTab() !== id) overlays.closeIfShowing("Find")
			cur.dispatch({ _tag: "Select", id })
			open.lastShown = open.shownAt = clock.currentTimeMillisUnsafe()
			open.unseen = false
			sessionTabs.add(id)
			cur.session.extensions.tabSelected(contents)
			hooks.syncPrompt()
			publish()
		}

		const hide = (shown: OpenTab) => {
			shown.lastShown = shown.shownAt = clock.currentTimeMillisUnsafe()
			shown.unseen = false
			hooks.clearLinkHover({ kind: "tab", id: shown.id })
			tabPersistence.changed(shown.profile)
			const contents = live(shown)
			if (contents !== undefined) {
				if (shown.id === chrome.fullScreenTab()) void runFork(exitPageFullScreen(contents))
				hooks.onHidePage(shown.id, contents)
			}
			if (shown.view === null || agent.isDriven(shown.id)) return
			const view = shown.view
			const release = views.capture(view)
			void runFork(
				hooks
					.takeSnapshot(shown)
					.pipe(
						Effect.timeout(SNAPSHOT_DEADLINE_MS),
						Effect.ignore,
						Effect.andThen(Effect.sync(release)),
					),
			)
		}

		const close = (id: TabId, reopenable: boolean) => {
			if (tearingDown()) return
			const open = tabs.get(id)
			if (open === undefined) return
			finishBack(open)
			hooks.onTabClosing(id)
			departing.delete(id)
			const owner = open.profile
			const place = open.shared ? { zone: "Today" as const, index: 0 } : placeInZone(owner.order, id)
			const wasActive = owner.activeTabId === id
			const closed =
				reopenable && place !== undefined
					? {
							...place,
							url: urlOf(open),
							title: titleOf(open),
							favicon: open.favicon,
							history: historyOf(open),
							pin: open.shared ? null : open.pin,
						}
					: undefined
			owner.dispatch({ _tag: "Close", id, keep: false, closed })
			if (closed !== undefined) sidebarUndo.closed(owner, id, closed)
			tabs.delete(id)
			sessionTabs.delete(id)
			groups.forget(id)
			leftPlaces.delete(id)
			hooks.onTabClosed(id)
			const nextActive = owner.activeTabId
			agent.forgetDriven(id)
			openers.delete(id)
			const shown = overlays.current()
			if (Overlay.guards.SplitDrop(shown) && shown.tab === id) splitView.endDrag()
			if (draggedTab === id) forgetDrag()
			hooks.closePage(open)
			if (hooks.peekOpener() === id) overlays.closeIfShowing("Peek")
			const nowCur = current()
			if (wasActive) {
				if (nextActive !== null && owner === nowCur) select(nextActive)
				else if (owner === nowCur) {
					overlays.closeIfShowing("SiteControls", "Find")
					overlays.fitIdle()
				}
			} else if (owner === nowCur) layout()
			hooks.syncPrompt()
			publish()
		}

		const closeAll = (ids: ReadonlyArray<TabId>, reopenable: boolean) => {
			const shown = ids.filter((id) => tabs.get(id)?.profile.activeTabId === id)
			for (const id of [...ids.filter((id) => !shown.includes(id)), ...shown]) close(id, reopenable)
		}

		const {
			sharesFavorites,
			sharedGrid,
			setShareFavorites,
			moveAcross,
			moveWithin,
			move,
			stopSharing,
			releaseShared,
			moveSharedFavorite,
			openSharedFavorite,
			onDispatchOrderChanged,
		} = makeTabMovement({
			tabs,
			profiles,
			current,
			prefs,
			changeLayout,
			isRestored: profileRegistry.isRestored,
			placeOf,
			splitWith,
			grouped: (id) => groups.groupOf(id) !== undefined,
			changed: tabPersistence.changed,
			showTabs: views.showTabs,
			publish,
			now: () => clock.currentTimeMillisUnsafe(),
			confirm: (message, detail, move) => {
				void runFork(
					desktop
						.ask(window, {
							kind: "Question",
							message,
							detail,
							buttons: ["Move", "Cancel"],
							defaultButton: 0,
							cancelButton: 1,
						})
						.pipe(
							Effect.map((answer) => {
								if (answer === 0 && !tearingDown()) move()
							}),
						),
				)
			},
			clearRename: (id) => {
				if (renamingTab === id) renamingTab = null
			},
			rememberPress: (choice) => {
				pressedChoice = choice
			},
			addTab,
			openTab,
			select,
			close,
			closeAll,
			closeAsking: (id) => hooks.closeAsking(id, true),
		})

		const selectTabAt = (index: number) => {
			const id = tabsShown().at(index)
			if (id !== undefined) selectShown(id)
		}

		const selectProfileAt = (index: number) => {
			const next = profiles[index]
			if (next !== undefined) selectProfile(next)
		}

		const showOtherProfile = (next: Profile) => {
			hooks.clearLinkHover({ kind: "all" })
			overlays.closeIfShowing("Peek", "FolderPreview")
			switcher.drop()
			overlays.closeIfShowing("TabSwitcher")
			hooks.dismissExtensionPopup()
			showProfile(next)
			splitView.endDrag()
			const cur = current()
			if (cur.activeTabId !== null) return select(cur.activeTabId)
			views.showTabs()
			overlays.closeIfShowing("SiteControls", "Find")
			ui.page.focus()
			hooks.syncPrompt()
			publish()
		}

		const selectProfile = (next: Profile) => {
			if (next === current()) return
			hooks.leavingProfile(() => showOtherProfile(next))
		}

		const stepProfile = (step: number) => {
			const index = profileStep(profiles.indexOf(current()), profiles.length, step)
			const next = index === null ? undefined : profiles[index]
			if (next !== undefined) selectProfile(next)
		}

		const cycle = (step: number) => {
			const shown = tabsShown()
			const cur = current()
			const activeOpen = cur.activeTabId === null ? undefined : tabs.get(cur.activeTabId)
			if (activeOpen === undefined || shown.length === 0) return
			const at = shown.findIndex((id) =>
				activeOpen.shared
					? tabs.get(id)?.favoriteKey === activeOpen.shared.from
					: id === activeOpen.id,
			)
			const next = shown[(at + step + shown.length) % shown.length]
			if (next !== undefined) selectShown(next)
		}

		const toggleActiveZone = (zone: TabZone) => {
			const cur = current()
			const placed = cur.activeTabId === null ? undefined : placeOf(cur.activeTabId)
			const open = placed === undefined ? undefined : tabs.get(placed.id)
			const owner = open?.profile
			if (placed === undefined || open === undefined || owner === undefined || open.shared) return
			const target = placed.zone === zone ? "Today" : zone
			const back = leftPlaces.get(placed.id)
			const lead = splitWith(placed.id)?.tabs[0] ?? placed.id
			const left = placeInZone(owner.order, lead)
			if (left !== undefined) {
				const folder = left.zone === "Pinned" ? (parentOf(owner.pinnedTree, lead) ?? null) : null
				const siblings =
					folder === null
						? owner.pinnedTree
						: (findFolder(owner.pinnedTree, folder)?.children ?? [])
				const inFolder = Math.max(
					0,
					siblings.findIndex((node) => node.id === lead),
				)
				leftPlaces.set(placed.id, { ...left, folder, inFolder })
			}
			if (back?.zone !== target) return move(placed.id, target, Infinity)
			if (
				target === "Pinned" &&
				(back.folder === null || findFolder(owner.pinnedTree, back.folder) !== undefined)
			)
				return pinnedFolders.moveTab(placed.id, back.folder, back.inFolder)
			move(placed.id, target, back.index)
		}

		// Register TabStore's hooks into lower tiers.
		chrome.registerHooks({
			switcher: switcher.drop,
			focusPage: () => (active() ?? ui.page).focus(),
			layout,
		})

		profileRegistry.registerHooks({
			registerTabPersistence: (owner) => tabPersistence.register(owner),
			changedTabPersistence: (owner, changes) => tabPersistence.changed(owner, changes),
			settlePins,
			onDispatchOrderChanged,
			selectProfile,
			selectExtensionTab: (owner, page) => {
				const tabId = tabIdOf(page)
				if (tabId !== undefined && tabId !== owner.adding && owner === current()) select(tabId)
			},
		})

		return {
			tabs,
			tabOfContents,
			departing,
			openers,
			windowOpeners,
			cancelBack,
			groups,
			pinnedFolders,
			tabPersistence,
			views,
			floatingSidebar,
			sidebar,
			splitView,
			switcher,
			registerHooks,
			verifyHooks,
			openedBehind: () => openedBehind,
			renamingTab: () => (renamingTab !== null && tabs.has(renamingTab) ? renamingTab : null),
			draggedFrom: () => draggedFrom,
			placeOf,
			tabIdOf,
			pageOf,
			ownerOf,
			shownTab,
			active,
			splitWith,
			shownTabs,
			isShown,
			shownOrder,
			forgetDrag,
			sharesFavorites,
			sharedGrid,
			setShareFavorites,
			contentsOf,
			candidatesOf,
			keepsPlace,
			goHome,
			canGoBack,
			goBackIn,
			drivenOrOpenedByDriven,
			keepRendering,
			openFolderPreview,
			settleFolderPreview,
			layout,
			addTab,
			openTab,
			openLink,
			addSleepingTab,
			reopenClosedTab,
			sidebarUndo,
			undoSidebarClose,
			sidebarUndoArmed,
			moveAcross,
			move,
			moveWithin,
			stopSharing,
			releaseShared,
			moveSharedFavorite,
			openSharedFavorite,
			renameTabLater,
			renameTab,
			selectTab,
			beginTabDrag,
			select,
			focusPane,
			close,
			closeAll,
			selectTabAt,
			selectProfileAt,
			selectProfile,
			stepProfile,
			goToPinnedPage,
			cycle,
			toggleActiveZone,
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
