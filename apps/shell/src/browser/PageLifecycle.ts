/**
 * Live page & engine lifecycle: waking sleeping tabs into native `View`s, attaching page event streams
 * (`attach`), engine switching (`switchPage` + cookie/storage carry), `beforeunload` and quit negotiation
 * (`closeAsking` / `letPagesGoForQuit`), hangs, untrusted/client certificates, device/display/pairing
 * choosers, context menus, snapshots, edge colour sampling, favicon tints, and page fullscreen.
 */
import { withoutTab } from "@bark/browser-state/tabs"
import {
	type DeviceRequest,
	type DisplayRequest,
	type EngineName,
	forEachEvent,
	type Frame,
	type Page,
	PageEvent,
	type PageMenu,
	type PressKeys,
	type StorageTransfer,
	type View,
} from "@bark/engine"
import { Desktop } from "@bark/engine/desktop"
import {
	type BrowserState,
	DEFAULT_PROFILE_ID,
	Overlay,
	PageProblem,
	type TabId,
	type ThemeColor,
} from "@bark/protocol"
import { Context, Effect, Layer, Match, Option, Stream } from "effect"
import { join } from "node:path"
import { historyOf, live, type OpenTab, type Profile, urlOf } from "../browser-model.ts"
import { tintOfIcon } from "../favicon-tint.ts"
import { isWebLink, opensFromPage, sameSite } from "../link-sites.ts"
import { edgeColorOf, PAGE_EDGE_HEIGHT } from "../page-color.ts"
import { pinOnPage, previousTab, samePage } from "../pinned-page.ts"
import { nextEngine, toggledEngine } from "../site-engines.ts"
import { keepsSnapshot, SNAPSHOT_DIR, SNAPSHOT_MAX_WIDTH, snapshotName } from "../snapshots.ts"
import { Storage } from "../storage.ts"
import { switchedHistory, webAddress } from "../web-address.ts"
import { AgentControl } from "./AgentControl.ts"
import { BrowserPrefs } from "./BrowserPrefs.ts"
import { BrowserRuntime } from "./BrowserRuntime.ts"
import { makeEngineAsks } from "./engine-asks.ts"
import { makeHangQuestions } from "./hang-questions.ts"
import { makePageClosing } from "./page-closing.ts"
import { makePageContextMenu } from "./page-context-menu.ts"
import { ProfileRegistry } from "./ProfileRegistry.ts"
import { TabStore } from "./TabStore.ts"
import { WindowChrome } from "./WindowChrome.ts"

const MOD_MENU = "Bark mods"
const WAKING_DEADLINE_MS = 4_000
const WAKING_AFTER_DOM_READY_MS = 250
const SNAPSHOT_AFTER_LOAD_MS = 1_500
const EDGE_SAMPLE_DELAY_MS = 120
const PAGE_BACKGROUND = "#ffffff"
const CLEAR_BACKGROUND = "#00000000"
const CARRY_STORAGE_TIMEOUT = "2 seconds"

interface PageLifecycleHooks {
	readonly remember?: (
		open: OpenTab,
		url: string,
		title: string,
		inPage: boolean,
		replace?: boolean,
	) => void
	readonly describePage?: (
		open: OpenTab,
		page: { readonly url: string; readonly title: string; readonly favicon: string | null },
	) => void
	readonly darken?: (owner: Profile, contents: Page) => void
	readonly openPeek?: (owner: Profile, url: string, opener: TabId) => void
	readonly peekOpener?: () => TabId | undefined
	readonly dismissPermissionPrompt?: (tab: TabId) => boolean
	readonly forgetSitePermissions?: (tab: TabId) => void
	readonly dropLeftFrames?: (tab: TabId) => void
	readonly forgetSignIns?: (tab: TabId) => void
	readonly syncPrompt?: () => void
	readonly linkRoutingSettled?: (open: OpenTab) => void
	readonly linkRoutingStopWatching?: (open: OpenTab) => void
	readonly linkRoutingRouteRedirect?: (open: OpenTab, url: string) => boolean
	readonly clearLinkHover?: (tab: TabId, fit?: boolean) => void
	readonly deleteBlockedCount?: (tab: TabId) => void
	readonly incrementBlockedCount?: (tab: TabId) => void
	readonly findTab?: () => TabId | null
	readonly stopFinding?: () => void
	readonly foundInPage?: (tab: TabId, result: Extract<PageEvent, { readonly _tag: "FoundInPage" }>) => void
	readonly boostFrame?: (owner: Profile, frame: Frame) => Effect.Effect<void>
	readonly hasPageModsOrBoost?: (owner: Profile, url: string) => boolean
	readonly pressed?: (page: Page, keys: PressKeys | undefined) => void
	readonly dismissExtensionPopup?: () => void
	readonly forgetFloatingVideo?: (tab: TabId) => void
	readonly modMenuOf?: (owner: Profile) => PageMenu
	readonly seekMedia?: (id: TabId, position: number) => void
}

interface MutablePageHooks {
	remember: (open: OpenTab, url: string, title: string, inPage: boolean, replace?: boolean) => void
	describePage: (
		open: OpenTab,
		page: { readonly url: string; readonly title: string; readonly favicon: string | null },
	) => void
	darken: (owner: Profile, contents: Page) => void
	openPeek: (owner: Profile, url: string, opener: TabId) => void
	peekOpener: () => TabId | undefined
	dismissPermissionPrompt: (tab: TabId) => boolean
	forgetSitePermissions: (tab: TabId) => void
	dropLeftFrames: (tab: TabId) => void
	forgetSignIns: (tab: TabId) => void
	syncPrompt: () => void
	linkRoutingSettled: (open: OpenTab) => void
	linkRoutingStopWatching: (open: OpenTab) => void
	linkRoutingRouteRedirect: (open: OpenTab, url: string) => boolean
	clearLinkHover: (tab: TabId, fit?: boolean) => void
	deleteBlockedCount: (tab: TabId) => void
	incrementBlockedCount: (tab: TabId) => void
	findTab: () => TabId | null
	stopFinding: () => void
	foundInPage: (tab: TabId, result: Extract<PageEvent, { readonly _tag: "FoundInPage" }>) => void
	boostFrame: (owner: Profile, frame: Frame) => Effect.Effect<void>
	hasPageModsOrBoost: (owner: Profile, url: string) => boolean
	pressed: (page: Page, keys: PressKeys | undefined) => void
	dismissExtensionPopup: () => void
	forgetFloatingVideo: (tab: TabId) => void
	modMenuOf: (owner: Profile) => PageMenu
	seekMedia: (id: TabId, position: number) => void
}

export class PageLifecycle extends Context.Service<PageLifecycle>()("bark/browser/PageLifecycle", {
	make: Effect.gen(function* () {
		const agent = yield* AgentControl
		const runtime = yield* BrowserRuntime
		const browserPrefs = yield* BrowserPrefs
		const chrome = yield* WindowChrome
		const profileRegistry = yield* ProfileRegistry
		const tabStore = yield* TabStore
		const desktop = yield* Desktop
		const storage = yield* Storage

		const {
			engine,
			routes,
			handoff,
			trial,
			chromiumSites,
			tabEngines,
			clock,
			runFork,
			tearingDown,
			publish,
		} = runtime
		const { prefs } = browserPrefs
		const { window, snapshots, tints, toasts, overlays } = chrome
		const { current, siteEngine, saveSiteEngines } = profileRegistry
		const {
			tabs,
			tabOfContents,
			departing,
			openers,
			windowOpeners,
			cancelBack,
			tabPersistence,
			views,
			floatingSidebar,
			splitView,
			placeOf,
			tabIdOf,
			shownTab,
			active,
			splitWith,
			isShown,
			shownOrder,
			candidatesOf,
			keepsPlace,
			goHome,
			drivenOrOpenedByDriven,
			layout,
			openTab,
			openLink,
			select,
			focusPane,
			close,
		} = tabStore

		const hooks: MutablePageHooks = {
			remember: () => {},
			describePage: () => {},
			darken: () => {},
			openPeek: () => {},
			peekOpener: () => undefined,
			dismissPermissionPrompt: () => false,
			forgetSitePermissions: () => {},
			dropLeftFrames: () => {},
			forgetSignIns: () => {},
			syncPrompt: () => {},
			linkRoutingSettled: () => {},
			linkRoutingStopWatching: () => {},
			linkRoutingRouteRedirect: () => false,
			clearLinkHover: () => {},
			deleteBlockedCount: () => {},
			incrementBlockedCount: () => {},
			findTab: () => null,
			stopFinding: () => {},
			foundInPage: () => {},
			boostFrame: () => Effect.void,
			hasPageModsOrBoost: () => false,
			pressed: () => {},
			dismissExtensionPopup: () => {},
			forgetFloatingVideo: () => {},
			modMenuOf: () => ({ label: MOD_MENU, items: [] }),
			seekMedia: () => {},
		}

		const REQUIRED_HOOKS: ReadonlyArray<keyof PageLifecycleHooks> = [
			"remember",
			"describePage",
			"darken",
			"openPeek",
			"peekOpener",
			"dismissPermissionPrompt",
			"forgetSitePermissions",
			"dropLeftFrames",
			"forgetSignIns",
			"syncPrompt",
			"linkRoutingSettled",
			"linkRoutingStopWatching",
			"linkRoutingRouteRedirect",
			"clearLinkHover",
			"deleteBlockedCount",
			"incrementBlockedCount",
			"findTab",
			"stopFinding",
			"foundInPage",
			"boostFrame",
			"hasPageModsOrBoost",
			"pressed",
			"dismissExtensionPopup",
			"forgetFloatingVideo",
			"modMenuOf",
			"seekMedia",
		]
		const registered = new Set<string>()
		const registerHooks = (next: PageLifecycleHooks) => {
			for (const [key, value] of Object.entries(next)) if (value !== undefined) registered.add(key)
			if (next.remember) hooks.remember = next.remember
			if (next.describePage) hooks.describePage = next.describePage
			if (next.darken) hooks.darken = next.darken
			if (next.openPeek) hooks.openPeek = next.openPeek
			if (next.peekOpener) hooks.peekOpener = next.peekOpener
			if (next.dismissPermissionPrompt) hooks.dismissPermissionPrompt = next.dismissPermissionPrompt
			if (next.forgetSitePermissions) hooks.forgetSitePermissions = next.forgetSitePermissions
			if (next.dropLeftFrames) hooks.dropLeftFrames = next.dropLeftFrames
			if (next.forgetSignIns) hooks.forgetSignIns = next.forgetSignIns
			if (next.syncPrompt) hooks.syncPrompt = next.syncPrompt
			if (next.linkRoutingSettled) hooks.linkRoutingSettled = next.linkRoutingSettled
			if (next.linkRoutingStopWatching) hooks.linkRoutingStopWatching = next.linkRoutingStopWatching
			if (next.linkRoutingRouteRedirect) hooks.linkRoutingRouteRedirect = next.linkRoutingRouteRedirect
			if (next.clearLinkHover) hooks.clearLinkHover = next.clearLinkHover
			if (next.deleteBlockedCount) hooks.deleteBlockedCount = next.deleteBlockedCount
			if (next.incrementBlockedCount) hooks.incrementBlockedCount = next.incrementBlockedCount
			if (next.findTab) hooks.findTab = next.findTab
			if (next.stopFinding) hooks.stopFinding = next.stopFinding
			if (next.foundInPage) hooks.foundInPage = next.foundInPage
			if (next.boostFrame) hooks.boostFrame = next.boostFrame
			if (next.hasPageModsOrBoost) hooks.hasPageModsOrBoost = next.hasPageModsOrBoost
			if (next.pressed) hooks.pressed = next.pressed
			if (next.dismissExtensionPopup) hooks.dismissExtensionPopup = next.dismissExtensionPopup
			if (next.forgetFloatingVideo) hooks.forgetFloatingVideo = next.forgetFloatingVideo
			if (next.modMenuOf) hooks.modMenuOf = next.modMenuOf
			if (next.seekMedia) hooks.seekMedia = next.seekMedia
		}
		const verifyHooks = () => {
			const missing = REQUIRED_HOOKS.filter((name) => !registered.has(name))
			if (missing.length > 0)
				throw new Error(`PageLifecycle missing required hooks: ${missing.join(", ")}`)
		}

		const untrustedHosts = new Set<string>()
		const certificateErrorOf = (url: string) =>
			/^https:\/\//i.test(url) && URL.canParse(url) && untrustedHosts.has(new URL(url).host)

		const trustedAnyway = new Set<string>()
		const askingTrust = new Map<string, Array<(trusted: boolean) => void>>()
		yield* engine.handleCertificates({
			untrusted: ({ url, error, fingerprint, mainFrame }) => {
				const host = URL.canParse(url) ? new URL(url).host : url
				const key = JSON.stringify([host, fingerprint])
				if (trustedAnyway.has(key)) return Option.some(Effect.succeed(true))
				if (!mainFrame) return Option.none()
				return Option.some(
					Effect.callback<boolean>((resume) => {
						const respond = (trusted: boolean) => resume(Effect.succeed(trusted))
						const waiting = askingTrust.get(key)
						if (waiting !== undefined) return void waiting.push(respond)
						askingTrust.set(key, [respond])
						const settle = (trusted: boolean) => {
							if (trusted) {
								trustedAnyway.add(key)
								untrustedHosts.add(host)
								publish()
							}
							for (const each of askingTrust.get(key) ?? []) each(trusted)
							askingTrust.delete(key)
						}
						runFork(
							desktop
								.ask(window, {
									kind: "Warning",
									message: `Your connection to ${host} is not private`,
									detail: `Its certificate is not trusted (${error}). Someone could be trying to read what you send it, such as passwords or card numbers.`,
									buttons: ["Go Back", "Visit Anyway"],
									defaultButton: 0,
									cancelButton: 0,
								})
								.pipe(Effect.map((response) => settle(response === 1))),
						)
					}),
				)
			},
			chooseClient: (url, certificates) => {
				const host = URL.canParse(url) ? new URL(url).host : url
				return desktop
					.ask(window, {
						kind: "Question",
						message: `${host} asks for a certificate to identify you`,
						detail: "Choose the certificate to send, or send none.",
						buttons: [
							...certificates.map(({ subject, issuer }) => `${subject} (${issuer})`),
							"Send None",
						],
						defaultButton: 0,
						cancelButton: certificates.length,
					})
					.pipe(
						Effect.map((response) =>
							response < certificates.length ? Option.some(response) : Option.none(),
						),
					)
			},
		})

		const MAX_TINTS = 512
		const setTint = (src: string, value: ThemeColor | null | undefined) => {
			if (!tints.has(src) && tints.size >= MAX_TINTS) {
				const oldest = tints.keys().next().value
				if (oldest !== undefined) tints.delete(oldest)
			}
			tints.set(src, value)
		}
		const tintOf = (open: OpenTab): ThemeColor | null => {
			const src = open.pin?.favicon ?? open.favicon
			if (src === null) return null
			if (tints.has(src)) return tints.get(src) ?? null
			setTint(src, undefined)
			void runFork(
				tintOfIcon(open.profile.session, src, desktop.pixels).pipe(
					Effect.tap((tint) =>
						Effect.sync(() => {
							setTint(src, tint)
							if (tint !== null) publish()
						}),
					),
				),
			)
			return null
		}

		const sampleEdge = (open: OpenTab): Effect.Effect<void> => {
			const view = open.view
			if (
				prefs().addressBar !== "TopBar" ||
				view === null ||
				open.waking !== null ||
				open.problem !== null
			)
				return Effect.void
			return view.captureTop(PAGE_EDGE_HEIGHT).pipe(
				Effect.map(Option.map((pixels) => edgeColorOf(pixels, "bgra"))),
				Effect.flatMap(
					Option.match({
						onNone: () => Effect.void,
						onSome: (color) =>
							Effect.sync(() => {
								if (open.view !== view || open.color === color) return
								open.color = color
								publish()
							}),
					}),
				),
				Effect.catchTag("CaptureFailed", () => Effect.void),
			)
		}

		const loadEnded = (contents: Page) =>
			contents.events.pipe(
				Stream.filter((event) => event._tag === "FinishedLoad" || event._tag === "StoppedLoading"),
				Stream.runHead,
				Effect.asVoid,
			)

		const sampleEdgeSoon = (open: OpenTab) =>
			Effect.forkChild(
				Effect.sleep(EDGE_SAMPLE_DELAY_MS).pipe(
					Effect.andThen(Effect.suspend(() => sampleEdge(open))),
				),
			).pipe(Effect.asVoid)

		const takeSnapshot = (open: OpenTab): Effect.Effect<void> => {
			const contents = live(open)
			if (contents === undefined || open.waking !== null || open.problem !== null) return Effect.void
			const url = contents.url()
			if (!keepsSnapshot(url) || open.profile.private) return Effect.void
			const dir = open.profile.dir
			const directory = join(dir, SNAPSHOT_DIR)
			return contents.snapshot(SNAPSHOT_MAX_WIDTH).pipe(
				Effect.flatMap(
					Option.match({
						onNone: () => Effect.void,
						onSome: (jpeg) =>
							storage.makeDirectory(directory).pipe(
								Effect.andThen(storage.write(join(directory, snapshotName(url)), jpeg)),
								Effect.andThen((written) =>
									Effect.sync(() => {
										if (!written) return
										snapshots.taken(dir, url)
										// A tab just hidden by the drag may have finished its first capture.
										const overlay = overlays.current()
										if (overlay?._tag === "SplitDrop" && overlay.tab === open.id)
											publish()
									}),
								),
							),
					}),
				),
				Effect.catchTag("CaptureFailed", () => Effect.void),
			)
		}

		const enterPageFullScreen = (open: OpenTab) => {
			if (tearingDown() || !isShown(open.id)) return
			chrome.setFullScreenTab(open.id)
			floatingSidebar.dock()
			publish()
			if (!window.isFullScreen()) {
				chrome.setFullScreenForPage(true)
				window.setFullScreen(true)
			}
			layout()
		}

		const leavePageFullScreen = (id: TabId) => {
			if (chrome.fullScreenTab() !== id) return
			chrome.setFullScreenTab(null)
			if (tearingDown()) return
			publish()
			if (chrome.fullScreenForPage() && window.isFullScreen()) window.setFullScreen(false)
			chrome.setFullScreenForPage(false)
			layout()
		}

		const engineAsks = makeEngineAsks({
			supportsHandoff: routes?.names.includes("WebKit") === true && routes.names.includes("Chromium"),
			tabs,
			profile: current,
			shownTab,
			closing: (id) => closing.isUnloading(id),
			now: () => clock.currentTimeMillisUnsafe(),
			switchPage: (open, url, swapped) => switchPage(open, url, "WebKit", swapped),
			syncPrompt: () => hooks.syncPrompt(),
			saveSiteEngines,
			seekMedia: (id, position) => hooks.seekMedia(id, position),
		})

		const canHandoff = () => {
			const cur = current()
			return !cur.private && (routes !== undefined || cur.id === DEFAULT_PROFILE_ID)
		}
		const trialPage = () => (trial && canHandoff() ? webAddress(active()?.url() ?? "") : undefined)

		const trialState = (): Pick<BrowserState, "engineTrial"> => {
			if (!trial) return {}
			const page = trialPage()
			const shown = shownTab()
			const cur = handoff?.current ?? (shown ? shown.engine : engine.name)
			const site = page === undefined ? null : siteEngine(page)
			const available = routes?.names ?? (["WebKit", "Chromium"] as const)
			return {
				engineTrial: {
					current: cur,
					next: nextEngine(available, cur),
					nextSite: handoff?.current === "Chromium" || !site ? null : nextEngine(available, site),
					sameWindow: routes !== undefined,
					origin: page?.origin ?? null,
					siteEngine: site,
				},
			}
		}

		const openInOtherEngine = (url: URL) => {
			overlays.closeIfShowing("Settings")
			if (handoff) {
				Match.value(handoff.current).pipe(
					Match.when("WebKit", () => toasts.show("OpeningChromium")),
					Match.when("Chromium", () => toasts.show("OpeningWebKit")),
					Match.exhaustive,
				)
				return handoff.open(url.href)
			}
			const open = shownTab()
			if (routes && open) {
				const destination = nextEngine(routes.names, open.engine)
				engineAsks.movedByPerson(open, url.href, destination)
				switchPage(open, url.href, destination)
			}
		}

		const routeToChromium = (input: string) => {
			if (handoff?.current !== "WebKit" || !canHandoff()) return false
			const url = webAddress(input)
			if (!url || !chromiumSites.has(url.origin)) return false
			openInOtherEngine(url)
			return true
		}

		const toggleSiteEngine = () => {
			const page = trialPage()
			if (!page || handoff?.current === "Chromium") return
			if (!routes) {
				if (!chromiumSites.delete(page.origin)) chromiumSites.add(page.origin)
				return publish()
			}
			const cur = current()
			cur.siteEngines = toggledEngine(cur.siteEngines, page.href, routes.names)
			saveSiteEngines(cur)
			const open = shownTab()
			if (open && open.engine !== siteEngine(page)) switchPage(open, page.href, siteEngine(page))
			else publish()
		}

		const enginePromptState = (): Pick<BrowserState, "enginePrompt"> => {
			const enginePrompt = engineAsks.shown()
			return enginePrompt === null ? {} : { enginePrompt }
		}

		const hangQuestions = yield* makeHangQuestions({
			window: () => window,
			isShown,
			tearingDown,
			runFork,
		})

		const setProblem = (open: OpenTab, problem: PageProblem | null) => {
			if (open.problem === null && problem === null) return
			open.problem = problem
			if (problem !== null) hooks.clearLinkHover(open.id, false)
			layout()
			publish()
		}

		const closePage = (open: OpenTab): void => {
			const { view, contents, watcher } = open
			if (view === null || contents === null) return
			closing.detached(open.id)
			hooks.clearLinkHover(open.id, false)
			open.view = null
			open.contents = null
			open.watcher = null
			open.heardAt = null
			open.media = null
			open.frameMedia.clear()
			open.waking = null
			watcher?.interruptUnsafe()
			tabOfContents.delete(contents.id)
			hangQuestions.stop(open.id)
			hooks.forgetSitePermissions(open.id)
			open.problem = null
			hooks.forgetSignIns(open.id)
			leavePageFullScreen(open.id)
			hooks.forgetFloatingVideo(open.id)
			views.detach(view)
			open.profile.session.extensions.tabRemoved(contents)
			if (!contents.isDestroyed()) contents.close("Unload")
		}

		const rest = (open: OpenTab) => {
			const id = open.id
			const owner = open.profile
			const wasActive = owner.activeTabId === id
			owner.dispatch({
				_tag: "Close",
				id,
				keep: true,
				next: previousTab(candidatesOf(owner), id) ?? null,
			})
			const nextActive = owner.activeTabId
			closePage(open)
			goHome(open)
			if (hooks.peekOpener() === id) overlays.closeIfShowing("Peek")
			const cur = current()
			if (wasActive) {
				if (nextActive !== null && owner === cur) select(nextActive)
				else if (owner === cur) {
					overlays.closeIfShowing("SiteControls", "Find")
					layout()
				}
			} else if (owner === cur) layout()
			hooks.syncPrompt()
			publish()
		}

		const leaveClosing = (open: OpenTab, keeps: boolean) => {
			const owner = open.profile
			if (splitWith(open.id) !== undefined) return
			if (owner.activeTabId === open.id) {
				const next = keeps
					? previousTab(candidatesOf(owner), open.id)
					: withoutTab(shownOrder(owner), owner.activeTabId, open.id).activeTabId
				if (next === undefined || next === null) return
				if (!keeps) departing.add(open.id)
				if (owner === current()) select(next)
				else owner.dispatch({ _tag: "Select", id: next })
				return
			}
			if (keeps) return
			departing.add(open.id)
			if (owner === current()) publish()
		}

		const closing = yield* makePageClosing({
			tabs,
			departing,
			window,
			tearingDown,
			runFork,
			publish,
			isShown,
			select,
			keepsPlace,
			changed: tabPersistence.changed,
			closePage,
			rest,
			leaveClosing,
			close,
			stayed: (id) => {
				cancelBack(id)
				tabStore.sidebarUndo.forget(id)
				engineAsks.stayed(id)
			},
		})
		const { closeAsking, letPagesGoForQuit, isClosing, askingToLeave } = closing

		const contextMenu = makePageContextMenu({
			desktop,
			ownerOf: tabStore.ownerOf,
			openLink,
			modMenuOf: (owner) => hooks.modMenuOf(owner),
		})

		const chooseDevice = ({ kind, asker, devices }: DeviceRequest) =>
			desktop.choose(window, [
				{
					title: Match.value(kind).pipe(
						Match.when("Bluetooth", () => `${asker} wants to pair with a Bluetooth device`),
						Match.when("Hid", () => `${asker} wants to connect to a device`),
						Match.when("Usb", () => `${asker} wants to connect to a USB device`),
						Match.when("Serial", () => `${asker} wants to connect to a serial port`),
						Match.when("Passkey", () => `Sign in to ${asker} with a passkey`),
						Match.exhaustive,
					),
					choices: devices,
				},
			])

		const chooseDisplay = ({ screens, windows }: DisplayRequest) =>
			desktop.choose(window, [
				{ title: "Share Your Screen", choices: screens },
				...(windows.length === 0 ? [] : [{ title: "Share a Window", choices: windows }]),
			])

		const confirmPairing = (pin: string | undefined) =>
			desktop
				.ask(window, {
					kind: "Question",
					message: "Pair with this Bluetooth device?",
					detail: pin === undefined ? "" : `Check that it shows the PIN ${pin}.`,
					buttons: ["Pair", "Cancel"],
					defaultButton: 0,
					cancelButton: 1,
				})
				.pipe(Effect.map((response) => response === 0))

		const watch = (contents: Page, handle: (event: PageEvent) => Effect.Effect<void>) =>
			runFork(forEachEvent(contents.events, handle, "A page's event"))

		const hearPresses = (contents: Page) =>
			watch(contents, (event) =>
				Effect.sync(() => {
					if (event._tag === "MouseDown") hooks.pressed(contents, event.keys)
				}),
			)

		const transfers = new WeakMap<OpenTab, StorageTransfer>()

		const loadCarrying = (page: Page, carry: Effect.Effect<void> | undefined, load: () => void) => {
			if (carry === undefined) return load()
			runFork(
				carry.pipe(
					Effect.timeout(CARRY_STORAGE_TIMEOUT),
					Effect.catch((error) =>
						Effect.logWarning("Could not carry site data between engines", error),
					),
					Effect.ensuring(
						Effect.sync(() => {
							if (page.url() === "" && !page.isLoading()) load()
						}),
					),
				),
			)
		}

		const syncCookies = (open: OpenTab, url: string) => {
			const source = open.signInSource ?? open.engine
			open.signInSource = null
			return tabEngines.syncCookies(open.profile.session, url, source)
		}

		const woke = (open: OpenTab, view: View) => {
			if (open.view !== view || open.waking === null) return
			open.waking = null
			view.setBackgroundColor(PAGE_BACKGROUND)
			publish()
		}

		const peeks = (open: OpenTab, contents: Page, target: string) => {
			const zone = placeOf(open.id)?.zone
			const cur = current()
			return (
				(zone === "Favorite" || zone === "Pinned") &&
				open.profile === cur &&
				cur.activeTabId === open.id &&
				overlays.current() === null &&
				isWebLink(target) &&
				!drivenOrOpenedByDriven(contents)
			)
		}

		const attach = (open: OpenTab, view: View) => {
			const owner = open.profile
			view.setBorderRadius(10)
			const contents = view.page
			open.engine = tabEngines.engineOfView(view)
			open.view = view
			open.contents = contents
			tabOfContents.set(contents.id, open.id)
			owner.adding = open.id
			owner.session.extensions.tabAdded(contents, window)
			owner.adding = null
			const currentActive = owner.activeTabId === null ? undefined : tabs.get(owner.activeTabId)?.view
			if (currentActive !== undefined && currentActive !== null && currentActive !== view) {
				owner.session.extensions.tabSelected(currentActive.page)
			}
			if (contents.url() !== "") hooks.remember(open, contents.url(), contents.title(), false)
			hooks.darken(owner, contents)

			contents.handle({
				openWindow: (target, disposition) => {
					if (!opensFromPage(target)) return "Deny"
					if (disposition === "NewWindow") return "Allow"
					if (disposition === "ForegroundTab" && peeks(open, contents, target)) {
						hooks.openPeek(owner, target, open.id)
						return "Deny"
					}
					const opened = openLink(owner, target, disposition !== "BackgroundTab")
					openers.set(opened.id, open.id)
					return "Deny"
				},
				keyDown: (key) => {
					if (key !== "Escape") return false
					if (!Overlay.guards.PermissionPrompt(overlays.current()) || shownTab() !== open)
						return false
					return hooks.dismissPermissionPrompt(open.id)
				},
				beforeUnload: () => closing.beforeUnload(open),
			})

			const handle = (event: PageEvent): Effect.Effect<void> =>
				PageEvent.$match(event, {
					StartedLoading: () => Effect.sync(publish),
					StoppedLoading: () =>
						Effect.gen(function* () {
							woke(open, view)
							publish()
							yield* sampleEdgeSoon(open)
							if (isShown(open.id))
								yield* Effect.forkChild(
									Effect.sleep(SNAPSHOT_AFTER_LOAD_MS).pipe(
										Effect.andThen(
											Effect.suspend(() =>
												isShown(open.id) &&
												open.view === view &&
												!contents.isLoading()
													? takeSnapshot(open)
													: Effect.void,
											),
										),
									),
								)
						}),
					FinishedLoad: () =>
						Effect.sync(() => {
							woke(open, view)
							hooks.linkRoutingSettled(open)
						}),
					DomReady: () =>
						Effect.forkChild(
							Effect.sleep(WAKING_AFTER_DOM_READY_MS).pipe(
								Effect.andThen(Effect.sync(() => woke(open, view))),
								Effect.andThen(Effect.suspend(() => sampleEdge(open))),
							),
						).pipe(Effect.asVoid),
					TitleChanged: ({ title, explicit }) =>
						Effect.sync(() => {
							open.title = title
							if (explicit)
								open.pin = pinOnPage(open.pin, { url: urlOf(open), title, favicon: null })
							tabPersistence.cosmetic(owner)
							if (explicit)
								hooks.describePage(open, { url: contents.url(), title, favicon: null })
							publish()
						}),
					Navigated: ({ url, traversal }) =>
						Effect.gen(function* () {
							setProblem(open, null)
							if (open.waking !== null)
								yield* Effect.forkChild(
									loadEnded(contents).pipe(
										Effect.timeoutOption(WAKING_DEADLINE_MS),
										Effect.andThen(Effect.sync(() => woke(open, view))),
									),
								)
							if (traversal === true) hooks.linkRoutingStopWatching(open)
							if (!hooks.linkRoutingRouteRedirect(open, url))
								hooks.remember(open, url, "", false)
							engineAsks.navigated(open.id, url)
							hooks.clearLinkHover(open.id, true)
							hooks.deleteBlockedCount(open.id)
							splitView.newDocument(open.id)
							publish()
							hooks.forgetSitePermissions(open.id)
							hooks.syncPrompt()
							if (hooks.findTab() === open.id) overlays.close()
							open.media = null
							open.frameMedia.clear()
							open.heardAt = contents.isAudible() ? performance.now() : null
							publish()
						}),
					NavigatedInPage: ({ url, mainFrame, replace }) =>
						Effect.gen(function* () {
							const title = contents.title()
							if (mainFrame)
								hooks.remember(open, url, title === url ? "" : title, true, replace)
							publish()
							if (mainFrame) yield* sampleEdgeSoon(open)
						}),
					StartedNavigation: ({ mainFrame, sameDocument }) =>
						Effect.sync(() => {
							if (mainFrame && !sameDocument) setProblem(open, null)
						}),
					FrameNavigated: ({ url, mainFrame, frame }) =>
						Effect.gen(function* () {
							if (!mainFrame) hooks.dropLeftFrames(open.id)
							if (frame !== undefined && hooks.hasPageModsOrBoost(owner, url))
								yield* Effect.forkChild(hooks.boostFrame(owner, frame))
						}),
					LoadFailed: ({ code, description, mainFrame, aborted }) =>
						Effect.sync(() => {
							if (mainFrame) open.homing = false
							if (mainFrame && !aborted) {
								hooks.linkRoutingStopWatching(open)
								woke(open, view)
								setProblem(open, PageProblem.cases.LoadFailed.make({ code, description }))
							}
						}),
					Unresponsive: () => Effect.sync(() => hangQuestions.ask(open, contents)),
					Responsive: () => Effect.sync(() => hangQuestions.stop(open.id)),
					RendererGone: ({ crashed }) =>
						Effect.sync(() => {
							hangQuestions.stop(open.id)
							hooks.forgetSitePermissions(open.id)
							hooks.forgetSignIns(open.id)
							hooks.syncPrompt()
							if (isClosing(open.id)) return closing.pageGone(open)
							woke(open, view)
							open.media = null
							open.frameMedia.clear()
							open.heardAt = null
							if (crashed && !contents.isDestroyed())
								setProblem(open, PageProblem.cases.Crashed.make({}))
							hooks.clearLinkHover(open.id, true)
						}),
					AudioChanged: ({ audible }) =>
						Effect.sync(() => {
							if (audible) open.heardAt = performance.now()
							publish()
						}),
					FaviconsChanged: ({ favicons }) =>
						Effect.gen(function* () {
							// "None" while the page loads keeps the icon last seen on the page or its site.
							open.favicon = Option.getOrNull(
								yield* open.profile.icons.resolve(
									urlOf(open),
									Option.fromUndefinedOr(favicons[0]),
								),
							)
							open.pin = pinOnPage(open.pin, {
								url: urlOf(open),
								title: "",
								favicon: open.favicon,
							})
							tabPersistence.cosmetic(owner)
							hooks.describePage(open, {
								url: contents.url(),
								title: "",
								favicon: open.favicon,
							})
							publish()
						}),
					FoundInPage: (result) => Effect.sync(() => hooks.foundInPage(open.id, result)),
					ContextMenu: ({ request }) => Effect.sync(() => contextMenu(contents, request)),
					OpenedWindow: ({ popup }) => Effect.sync(() => windowOpeners.set(popup.id, open.id)),
					MouseDown: ({ keys }) =>
						Effect.sync(() => {
							hooks.pressed(contents, keys)
							tabStore.sidebarUndo.leave()
							publish()
							hooks.linkRoutingStopWatching(open)
							if (agent.isDriven(open.id)) return
							hooks.dismissExtensionPopup()
							focusPane(open.id)
						}),
					Focused: () => Effect.sync(() => focusPane(open.id)),
					RequestBlocked: () =>
						Effect.sync(() => {
							hooks.incrementBlockedCount(open.id)
							if (shownTab() === open) publish()
						}),
					EnteredFullScreen: () => Effect.sync(() => enterPageFullScreen(open)),
					LeftFullScreen: () => Effect.sync(() => leavePageFullScreen(open.id)),
					Destroyed: () =>
						Effect.sync(() => {
							hangQuestions.stop(open.id)
							if (open.contents !== contents) return
							closing.pageGone(open)
						}),
				})
			open.watcher = watch(contents, handle)
		}

		const wake = (open: OpenTab): View => {
			const view = tabEngines.createView(open.profile.session, open.engine)
			attach(open, view)
			view.setBackgroundColor(CLEAR_BACKGROUND)
			open.waking = { snapshot: snapshots.url(open.profile.dir, open.url) }
			const { history } = open
			open.history = null
			if (history !== null) open.committed = history
			const url = history?.entries[history.index]?.url ?? open.url
			// A tab restored or asleep knows its page's icon before its page does.
			const { icons } = open.profile
			runFork(
				Effect.all([
					icons.seed(url, Option.fromNullOr(open.favicon)),
					open.pin === null
						? Effect.void
						: icons.seed(open.pin.url, Option.fromNullOr(open.pin.favicon)),
				]),
			)
			open.homing = open.pin !== null && samePage(url, open.pin.url)
			const load = () => {
				if (open.view !== view || view.page.isDestroyed()) return
				if (history === null) view.page.load(url)
				else view.page.restore(history)
			}
			const transfer = transfers.get(open)
			transfers.delete(open)
			const carryStorage = transfer
				? transfer(view.page)
				: routes?.prepareStorage?.(open.profile.session, view.page, url, open.engine)
			const cookies = syncCookies(open, url)
			const carry = carryStorage
				? Effect.all([carryStorage, cookies ?? Effect.void], { concurrency: 2, discard: true })
				: cookies
			loadCarrying(view.page, carry, load)
			return view
		}

		const switchPage = (open: OpenTab, url: string, destination: EngineName, swapped?: () => void) => {
			if (isClosing(open.id)) return
			const history = switchedHistory(historyOf(open), url)
			const carriesSignIn = sameSite(urlOf(open), url)
			let transfer: StorageTransfer | undefined
			const swap = () => {
				if (hooks.findTab() === open.id) hooks.stopFinding()
				closePage(open)
				if (transfer) transfers.set(open, transfer)
				open.signInSource = carriesSignIn ? open.engine : null
				open.engine = destination
				open.url = url
				open.committed = null
				open.history = history
				if (isShown(open.id)) select(open.id)
				else wake(open)
				swapped?.()
			}
			const page = open.contents
			const leave = () => {
				if (open.contents !== page || tabs.get(open.id) !== open || closing.isUnloading(open.id))
					return
				if (tabEngines.asksToLeave(open.engine) && live(open)) {
					open.switching = swap
					closeAsking(open.id, false)
				} else swap()
			}
			const capture = page && routes?.captureStorage(open.profile.session, page, url, destination)
			if (capture)
				runFork(
					capture.pipe(
						Effect.map((send) => {
							transfer = send
							leave()
						}),
					),
				)
			else leave()
		}

		const navigate = (open: OpenTab, url: string) => {
			const destination = tabEngines.forAddress(open.profile, url)
			if (routes && open.engine !== destination) return switchPage(open, url, destination)
			if (open.view === null) {
				open.url = url
				tabPersistence.changed(open.profile)
				open.history = null
				wake(open).page.focus()
			} else {
				open.homing = open.pin !== null && samePage(url, open.pin.url)
				open.view.page.load(url)
				open.view.page.focus()
			}
		}

		const loosePage = (owner: Profile) => {
			const view = tabEngines.createView(owner.session, engine.name)
			view.setBorderRadius(10)
			hooks.darken(owner, view.page)
			return view
		}

		const closeLoosePage = (view: View) => view.page.close()

		// Register PageLifecycle's hooks into TabStore and ProfileRegistry.
		tabStore.registerHooks({
			wake,
			closePage,
			closeAsking,
			switchPage,
			takeSnapshot,
			sampleEdge,
			onTabClosing: closing.onTabClosing,
			onTabClosed: (id) => {
				engineAsks.forget(id)
				hooks.deleteBlockedCount(id)
			},
		})

		profileRegistry.registerHooks({
			chooseDisplay,
			chooseDevice,
			confirmPairing,
			createExtensionTab: (owner, url, isActive, source) => {
				const open = openTab(
					owner,
					url,
					isActive,
					"Today",
					source ?? routes?.extensionEngine ?? engine.name,
				)
				return (open.view ?? wake(open)).page
			},
			removeExtensionTab: (page) => {
				const tabId = tabIdOf(page)
				if (tabId === undefined) return
				closing.removeTab(tabId)
			},
			createExtensionWindow: (owner, urls, source) => {
				for (const url of urls) openTab(owner, url, true, "Today", source)
			},
		})

		return {
			registerHooks,
			verifyHooks,
			isClosing,
			askingToLeave,
			certificateErrorOf,
			tintOf,
			sampleEdge,
			leavePageFullScreen,
			engineAsks,
			enginePromptState,
			trialPage,
			trialState,
			openInOtherEngine,
			routeToChromium,
			toggleSiteEngine,
			setProblem,
			closePage,
			closeAsking,
			letPagesGoForQuit,
			contextMenu,
			watch,
			hearPresses,
			loadCarrying,
			peeks,
			attach,
			wake,
			navigate,
			loosePage,
			closeLoosePage,
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
