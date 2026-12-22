/** Tab menus and navigation share the same selection, routing and close policy. */
import type { Page } from "@bark/engine"
import { Desktop } from "@bark/engine/desktop"
import { clearedToday, linksIn, MAX_PASTED_LINKS } from "@bark/protocol"
import { Context, Effect, Layer, Match, Option, Schema } from "effect"
import { live, type Profile, titleOf, urlOf } from "../browser-model.ts"
import { markdownLink } from "../markdown.ts"
import { togglePictureInPicture } from "../media.ts"
import { pasteLine } from "../paste-and-go.ts"
import { originOf } from "../permissions.ts"
import { BrowserRuntime } from "./BrowserRuntime.ts"
import type { ActionHandlers, FeatureCommands } from "./commands.ts"
import { PageLifecycle } from "./PageLifecycle.ts"
import { ProfileRegistry } from "./ProfileRegistry.ts"
import { SecondaryWindows } from "./SecondaryWindows.ts"
import { SiteControls } from "./SiteControls.ts"
import { makeTabMenus } from "./tab-menus.ts"
import { TabMaintenance } from "./TabMaintenance.ts"
import { TabStore } from "./TabStore.ts"
import { WindowChrome } from "./WindowChrome.ts"

const PageAction = Schema.Literals([
	"CloseTab",
	"CopyUrl",
	"CopyMarkdownUrl",
	"Reload",
	"ReloadWithoutCache",
	"ClearCacheAndReload",
	"GoBack",
	"GoForward",
	"ZoomIn",
	"ZoomOut",
	"ActualSize",
	"Print",
	"OpenDevTools",
])
type PageAction = typeof PageAction.Type
export const isPageAction = Schema.is(PageAction)

export class NavigationCommands extends Context.Service<NavigationCommands>()(
	"bark/browser/NavigationCommands",
	{
		make: Effect.gen(function* () {
			const { engine, runFork, unsupported, publish } = yield* BrowserRuntime
			const { ui, toasts, overlays, menus, openPalette } = yield* WindowChrome
			const { profiles, current, profileOf, clearCache } = yield* ProfileRegistry
			const {
				tabs,
				groups,
				pinnedFolders,
				tabPersistence,
				sidebar,
				splitView,
				switcher,
				placeOf,
				tabIdOf,
				shownTab,
				active,
				splitWith,
				isShown,
				forgetDrag,
				sharesFavorites,
				setShareFavorites,
				goBackIn,
				openFolderPreview,
				openTab,
				addSleepingTab,
				reopenClosedTab,
				sidebarUndo,
				moveAcross,
				move,
				moveWithin,
				moveSharedFavorite,
				openSharedFavorite,
				renameTabLater,
				renameTab,
				selectTab,
				beginTabDrag,
				select,
				goToPinnedPage,
				cycle,
				toggleActiveZone,
			} = yield* TabStore
			const { trialPage, openInOtherEngine, toggleSiteEngine, closeAsking, wake } = yield* PageLifecycle
			const { floatingVideos, peekCard, linkRouting } = yield* SecondaryWindows
			const sleepAndArchive = yield* TabMaintenance
			const { sitePermissions, zoomSite, clearSiteData } = yield* SiteControls
			const desktop = yield* Desktop

			/**
			 * Opens the links as Pinned tabs, asleep but the first, which shows, in a new folder at the end of
			 * Pinned whose name is edited, as pasting a list of links into Arc makes a folder of them.
			 */
			const openLinksInFolder = (urls: ReadonlyArray<string>) => {
				const links = urls.slice(0, MAX_PASTED_LINKS)
				if (links.length === 0) return
				const owner = current()
				const ids = links.map((url) => addSleepingTab(owner, "Pinned", { url }))
				pinnedFolders.create(owner, null, owner.pinnedTree.length, ids)
				const first = ids[0]
				if (first !== undefined) select(first)
			}

			const tabMenus = makeTabMenus({
				tabs,
				profiles,
				current,
				active,
				showMenu: menus.show,
				closeOverlay: overlays.close,
				showToast: (kind) => toasts.show(kind),
				copy: (text) => desktop.writeText(text),
				runFork,
				publish,
				viewsSource: !unsupported.includes("ViewSource"),
				placeOf,
				splitWith,
				isShown,
				select,
				move,
				moveWithin,
				moveAcross,
				goToPinnedPage,
				sharesFavorites,
				movePinnedTab: (id, folder, index) => pinnedFolders.moveTab(id, folder, index),
				createFolder: pinnedFolders.create,
				folderOwner: pinnedFolders.ownerOf,
				renameFolderLater: pinnedFolders.renameLater,
				toggleFolderCollapsed: pinnedFolders.toggleCollapsed,
				removeFolder: pinnedFolders.remove,
				renameTabLater,
				tabChanged: (owner) => tabPersistence.changed(owner),
				openTab,
				closeAsking,
				archive: sleepAndArchive.archive,
				closingFromSidebar: sidebarUndo.expect,
				splitWithTab: (id, side) => splitView.withTab(id, side),
				separateSplit: (owner, id) => splitView.separate(owner, id),
				swapPanes: (a, b) => splitView.swap(a, b),
				clearSiteData,
				savePermissions: (next) => sitePermissions.save(next),
				zoomSite,
				stopWatchingRedirects: (contents) => linkRouting.stopWatchingPage(contents),
				toggleSidebar: () => sidebar.toggle(),
			})

			const runPageAction = (
				contents: Page,
				id: PageAction,
				closePage: () => void,
				owner = current(),
			) => {
				if (contents.isDestroyed()) return
				Match.value(id).pipe(
					Match.when("CloseTab", closePage),
					Match.when("CopyUrl", () => desktop.writeText(contents.url())),
					Match.when("CopyMarkdownUrl", () =>
						desktop.writeText(markdownLink(contents.title(), contents.url())),
					),
					Match.when("Reload", () => contents.reload()),
					Match.when("ReloadWithoutCache", () => contents.reloadIgnoringCache()),
					Match.when("ClearCacheAndReload", () => clearCache(owner, contents)),
					Match.when("GoBack", () => {
						if (contents.canGoBack()) contents.goBack()
					}),
					Match.when("GoForward", () => {
						if (contents.canGoForward()) contents.goForward()
					}),
					Match.when("ZoomIn", () => zoomSite("In", contents)),
					Match.when("ZoomOut", () => zoomSite("Out", contents)),
					Match.when("ActualSize", () => zoomSite("Reset", contents)),
					Match.when("Print", () => contents.print()),
					Match.when("OpenDevTools", () => contents.openDevTools()),
					Match.exhaustive,
				)
			}

			const addressOf = (tab: Page | undefined) => {
				if (tab === undefined) return ""
				const id = tabIdOf(tab)
				const open = id === undefined ? undefined : tabs.get(id)
				return open === undefined ? tab.url() : urlOf(open)
			}

			const actions = {
				NewTab: () => openPalette("NewTab"),
				OpenLocation: () => openPalette("CurrentTab"),
				CloseTab: (_, reopenable) => {
					const activeId = current().activeTabId
					if (activeId !== null) closeAsking(activeId, reopenable)
				},
				ReopenClosedTab: reopenClosedTab,
				OpenInTab: () => peekCard.openPeekInTab(),
				OpenLittleArcIn: () => undefined,
				OpenInOtherEngine: () => {
					const page = trialPage()
					if (page) openInOtherEngine(page)
				},
				ToggleSiteEngine: toggleSiteEngine,
				DuplicateTab: (tab) => {
					const url = addressOf(tab)
					if (url !== "") openTab(current(), url, true, "Today")
				},
				CopyUrl: (tab) => {
					const url = addressOf(tab)
					if (url === "") return
					desktop.writeText(url)
					toasts.show("CopiedUrl")
				},
				CopyMarkdownUrl: (tab) => {
					const url = addressOf(tab)
					if (tab === undefined || url === "") return
					const id = tabIdOf(tab)
					const open = id === undefined ? undefined : tabs.get(id)
					desktop.writeText(markdownLink(open === undefined ? tab.title() : titleOf(open), url))
					toasts.show("CopiedMarkdownUrl")
				},
				Reload: (tab) => tab?.reload(),
				ReloadWithoutCache: (tab) => tab?.reloadIgnoringCache(),
				ClearCache: () => clearCache(current(), undefined),
				ClearCacheAndReload: (tab) => {
					const shown = shownTab()
					const page = tab ?? (shown === undefined ? undefined : wake(shown).page)
					if (page !== undefined) clearCache(current(), page)
				},
				GoBack: (tab, reopenable) => {
					const id = tab === undefined ? undefined : tabIdOf(tab)
					const open = id === undefined ? undefined : tabs.get(id)
					if (open !== undefined) goBackIn(open, reopenable)
					else tab?.goBack()
				},
				GoForward: (tab) => tab?.goForward(),
				NextTab: () => cycle(1),
				PreviousTab: () => cycle(-1),
				RecentTab: () => switcher.step(1),
				RecentTabBackward: () => switcher.step(-1),
				NewLittleArc: () => openPalette("LittleArc"),
				PasteAndGo: () =>
					void runFork(
						desktop.readText.pipe(
							Effect.map((text) => Option.getOrUndefined(text)),
							Effect.andThen((text) =>
								Effect.sync(() => {
									// Several links copied at once open together, in a folder of their own.
									const links = text === undefined ? [] : linksIn(text)
									if (links.length > 1) return openLinksInFolder(links)
									const line = pasteLine(text)
									if (line !== null) linkRouting.openInput(line)
								}),
							),
						),
					),
				TogglePin: () => toggleActiveZone("Pinned"),
				ToggleFavorite: () => toggleActiveZone("Favorite"),
				ClearToday: (_, reopenable) => {
					const cur = current()
					const ids = clearedToday(cur.order, cur.splits, cur.activeTabId).map(
						(placed) => placed.id,
					)
					sidebarUndo.expect(ids)
					sleepAndArchive.archive(cur, ids, "Cleared", reopenable)
				},
				PictureInPicture: (tab) => {
					if (!engine.capabilities.pictureInPicture) return
					const id = current().activeTabId
					if (tab === undefined || id === null) return
					floatingVideos.forget(id)
					void runFork(togglePictureInPicture(tab))
				},
				OpenDevTools: (tab) => tab?.openDevTools(),
				OpenUiDevTools: () => ui.page.openDevTools(true),
				NewFolder: pinnedFolders.createNew,
				SplitView: () => openPalette("Split"),
				SeparateSplit: splitView.separateShown,
				FlipSplit: splitView.flip,
				ExpandSplitPane: splitView.expandPane,
				CloseSplitPane: splitView.closePane,
				ViewSource: (tab) => {
					if (tab !== undefined && originOf(tab.url()) !== null)
						openTab(current(), `view-source:${tab.url()}`, true, "Today")
				},
				Print: (tab) => tab?.print(),
			} satisfies Partial<ActionHandlers>
			const commands = {
				OpenLinksInFolder: ({ urls }) => openLinksInFolder(urls),
				PointTabSwitcher: ({ index }) => switcher.point(index),
				EndTabSwitcher: ({ go }) => switcher.end(go),
				SelectTab: ({ id, pressed }) => selectTab(id, pressed === true),
				MoveSharedFavorite: ({ id, index, picks }) => moveSharedFavorite(id, index, picks),
				OpenSharedFavorite: ({ id }) => openSharedFavorite(id),
				CloseTab: ({ id }) => {
					sidebarUndo.expect([id])
					closeAsking(id, true)
				},
				GoToPinnedPage: ({ id }) => goToPinnedPage(id),
				ReloadTab: ({ id }) => {
					const open = tabs.get(id)
					const contents = open === undefined ? undefined : live(open)
					linkRouting.stopWatchingPage(contents)
					contents?.reload()
				},
				MoveTab: ({ id, zone, index, picks }) => move(id, zone, index, picks),
				...pinnedFolders.commands,
				ShowFolderMenu: ({ id, x, y }) => tabMenus.folder(id, x, y),
				RenameTab: ({ id, name }) => renameTab(id, name),
				EditTabName: ({ id }) => renameTabLater(id),
				OpenPalette: ({ mode }) => openPalette(mode),
				MoveTabsToProfile: ({ ids, profile: to }) => {
					const target = profileOf(to)
					if (target !== undefined)
						moveAcross(ids, target, ([moved]) => moved !== undefined && select(moved))
				},
				ShowTabMenu: ({ id, x, y, picks }) =>
					picks !== undefined && picks.length > 1 && picks.includes(id)
						? tabMenus.pickedTabs(id, picks, x, y)
						: tabMenus.tab(id, x, y),
				ShowSiteMenu: ({ x, y }) => tabMenus.site(x, y),
				ShowNavigationMenu: ({ x, y }) => tabMenus.navigation(x, y),
				OpenFolderPreview: ({ id, anchor }) => openFolderPreview(id, anchor),
				ToggleGroupCollapsed: ({ id }) => groups.toggleCollapsed(id),
				CloseGroup: ({ id }) => {
					sidebarUndo.expect(groups.all().find((group) => group.id === id)?.tabs ?? [])
					groups.closeGroup(id, true)
				},
				...sleepAndArchive.commands,
				BeganTabDrag: ({ id }) => beginTabDrag(id),
				EndedTabDrag: () => {
					forgetDrag()
					splitView.endDrag()
				},
				...splitView.commands,
				SetShareFavorites: ({ enabled }) => setShareFavorites(enabled),
			} satisfies FeatureCommands
			return { actions, commands, runPageAction }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
