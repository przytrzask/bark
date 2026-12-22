/**
 * The menus the browser draws itself for the sidebar and the site controls (`browser/menus.ts` shows them):
 * a tab's own, the one on several tabs picked together, a folder's, the rest of the site controls, and a
 * narrow sidebar's navigation. Each row runs one of the browser's own actions, which it is handed.
 */
import { shownIdsOf } from "@bark/browser-state"
import {
	findFolder,
	foldersOf,
	parentOf,
	type PinnedTree,
	tabsOf as pinnedTabsOf,
} from "@bark/browser-state/pinned"
import type { Placed } from "@bark/browser-state/tabs"
import type { Page } from "@bark/engine"
import { MenuItem } from "@bark/engine/desktop"
import {
	type ArchiveReason,
	type FolderId,
	MAX_SPLIT_TABS,
	type SplitId,
	type SplitSide,
	type TabId,
	type TabZone,
	todayBelow,
	type ToastKind,
	type ZoomDirection,
} from "@bark/protocol"
import type { Effect, Fiber } from "effect"
import { type OpenTab, type Profile, titleOf, urlOf } from "../browser-model.ts"
import { atPin, pinOf } from "../pinned-page.ts"
import { type Decision, originOf, withoutOrigin } from "../permissions.ts"

export interface TabMenusOptions {
	readonly tabs: ReadonlyMap<TabId, OpenTab>
	readonly profiles: ReadonlyArray<Profile>
	/** The profile on screen. */
	readonly current: () => Profile
	/** The page of the tab on screen. */
	readonly active: () => Page | undefined
	readonly showMenu: (label: string, items: ReadonlyArray<MenuItem>, x: number, y: number) => void
	readonly closeOverlay: () => void
	readonly showToast: (kind: ToastKind) => void
	readonly copy: (text: string) => void
	readonly runFork: (effect: Effect.Effect<void>) => Fiber.Fiber<void>
	readonly publish: () => void
	/** Whether the engine shows a page's source (`view-source:`). */
	readonly viewsSource: boolean
	readonly placeOf: (id: TabId) => Placed | undefined
	readonly splitWith: (
		id: TabId,
	) => { readonly id: SplitId; readonly tabs: ReadonlyArray<TabId> } | undefined
	readonly isShown: (id: TabId) => boolean
	readonly select: (id: TabId) => void
	readonly move: (id: TabId, zone: TabZone, index: number) => void
	readonly moveWithin: (owner: Profile, ids: ReadonlyArray<TabId>, zone: TabZone, index: number) => void
	readonly moveAcross: (
		ids: ReadonlyArray<TabId>,
		target: Profile,
		land?: (moved: ReadonlyArray<TabId>) => void,
	) => void
	readonly goToPinnedPage: (id: TabId) => void
	readonly sharesFavorites: () => boolean
	readonly movePinnedTab: (id: TabId, folder: FolderId | null, index: number) => void
	readonly createFolder: (
		owner: Profile,
		parent: FolderId | null,
		index: number,
		add: ReadonlyArray<TabId>,
	) => FolderId
	readonly folderOwner: (id: FolderId) => Profile | undefined
	readonly renameFolderLater: (id: FolderId) => void
	readonly toggleFolderCollapsed: (id: FolderId) => void
	readonly removeFolder: (id: FolderId, closeTabs: boolean) => void
	readonly renameTabLater: (id: TabId) => void
	/** The tab's pin, or its saved state, changed. */
	readonly tabChanged: (owner: Profile) => void
	readonly openTab: (owner: Profile, url: string, activate: boolean, zone: TabZone) => OpenTab
	readonly closeAsking: (id: TabId, reopenable: boolean) => void
	/** The tabs a menu is about to close, so ⌘Z brings them back. */
	readonly closingFromSidebar: (ids: ReadonlyArray<TabId>) => void
	readonly archive: (
		owner: Profile,
		ids: ReadonlyArray<TabId>,
		reason: ArchiveReason,
		reopenable: boolean,
	) => void
	readonly splitWithTab: (id: TabId, side: SplitSide) => void
	readonly separateSplit: (owner: Profile, id: SplitId) => void
	readonly swapPanes: (a: TabId, b: TabId) => void
	readonly clearSiteData: (contents: Page) => Effect.Effect<void>
	readonly savePermissions: (next: ReadonlyArray<Decision>) => void
	readonly zoomSite: (direction: ZoomDirection) => void
	/** A reload is not a redirect: the page's routing stops watching for one. */
	readonly stopWatchingRedirects: (contents: Page | undefined) => void
	readonly toggleSidebar: () => void
}

export const makeTabMenus = ({
	tabs,
	profiles,
	current,
	active,
	showMenu,
	closeOverlay,
	showToast,
	copy,
	runFork,
	publish,
	viewsSource,
	placeOf,
	splitWith,
	isShown,
	select,
	move,
	moveWithin,
	moveAcross,
	goToPinnedPage,
	sharesFavorites,
	movePinnedTab,
	createFolder,
	folderOwner,
	renameFolderLater,
	toggleFolderCollapsed,
	removeFolder,
	renameTabLater,
	tabChanged,
	openTab,
	closeAsking,
	archive,
	closingFromSidebar,
	splitWithTab,
	separateSplit,
	swapPanes,
	clearSiteData,
	savePermissions,
	zoomSite,
	stopWatchingRedirects,
	toggleSidebar,
}: TabMenusOptions) => {
	/**
	 * What a split tab's menu offers to swap it with, as in Arc's pane menu: Swap Panes in a split of two,
	 * else a Swap With submenu of the other panes in order.
	 */
	const swapItems = (id: TabId, members: ReadonlyArray<TabId>): Array<MenuItem> => {
		const others = members.filter((tab) => tab !== id)
		const [only] = others
		if (only === undefined || !members.includes(id)) return []
		if (others.length === 1)
			return [MenuItem.Action({ label: "Swap Panes", run: () => swapPanes(id, only) })]
		return [
			MenuItem.Submenu({
				label: "Swap With",
				items: others.map((other) => {
					const open = tabs.get(other)
					return MenuItem.Action({
						label: open === undefined ? "Pane" : titleOf(open),
						run: () => swapPanes(id, other),
					})
				}),
			}),
		]
	}

	/** A folder's name with the folders it is in, for menus: `Work › Docs`. */
	const folderPath = (tree: PinnedTree, id: FolderId): string => {
		const folder = findFolder(tree, id)
		const parent = parentOf(tree, id) ?? null
		const name = folder?.name ?? ""
		return parent === null ? name : `${folderPath(tree, parent)} › ${name}`
	}

	const folderMenu = (id: FolderId, x: number, y: number) => {
		const owner = folderOwner(id)
		const folder = owner === undefined ? undefined : findFolder(owner.pinnedTree, id)
		if (owner === undefined || folder === undefined) return
		const count = pinnedTabsOf(folder.children).length
		showMenu(
			"Folder",
			[
				MenuItem.Action({ label: "Rename Folder…", run: () => renameFolderLater(id) }),
				MenuItem.Action({
					label: folder.collapsed ? "Expand Folder" : "Collapse Folder",
					run: () => toggleFolderCollapsed(id),
				}),
				MenuItem.Action({
					label: "New Folder Inside",
					run: () => {
						if (folder.collapsed) toggleFolderCollapsed(id)
						createFolder(owner, id, 0, [])
					},
				}),
				MenuItem.Separator(),
				MenuItem.Action({
					label: "Remove Folder, Keep Tabs",
					run: () => removeFolder(id, false),
				}),
				MenuItem.Action({
					label: count === 1 ? "Delete Folder and Its Tab" : `Delete Folder and Its ${count} Tabs`,
					enabled: count > 0,
					run: () => removeFolder(id, true),
				}),
			],
			x,
			y,
		)
	}

	/**
	 * The rest of the site controls, from the popover's "…": what is too rare or too final for a row.
	 * Picking one closes the popover, since most of them reload the page under it.
	 */
	const siteMenu = (x: number, y: number) => {
		const contents = active()
		if (contents === undefined) return
		const url = contents.url()
		const origin = originOf(url)
		const item = (label: string, enabled: boolean, click: () => void) =>
			MenuItem.Action({
				label,
				enabled,
				run: () => {
					closeOverlay()
					click()
				},
			})
		showMenu(
			"More Site Controls",
			[
				item("Clear Cookies and Site Data", origin !== null, () => {
					runFork(clearSiteData(contents))
				}),
				item(
					"Reset Permissions for This Site",
					current().decisions.some((each) => each.origin === origin),
					() => {
						if (origin !== null) savePermissions(withoutOrigin(current().decisions, origin))
					},
				),
				MenuItem.Separator(),
				item("Actual Size", Math.round(contents.zoom() * 100) !== 100, () => zoomSite("Reset")),
				item("Reload Without Cache", true, () => {
					stopWatchingRedirects(contents)
					contents.reloadIgnoringCache()
				}),
				...(!viewsSource
					? []
					: [
							MenuItem.Separator(),
							item("View Page Source", origin !== null, () => {
								openTab(current(), `view-source:${url}`, true, "Today")
							}),
						]),
			],
			x,
			y,
		)
	}

	/** A narrow sidebar's "…" (`ShowNavigationMenu`): Reload and Hide Sidebar, which its top row drops. */
	const navigationMenu = (x: number, y: number) => {
		const contents = active()
		showMenu(
			"Navigation",
			[
				MenuItem.Action({
					label: "Reload",
					enabled: contents !== undefined,
					run: () => {
						stopWatchingRedirects(contents)
						contents?.reload()
					},
				}),
				MenuItem.Action({ label: "Hide Sidebar", enabled: true, run: toggleSidebar }),
			],
			x,
			y,
		)
	}

	/** The tab's own menu, from a right click in the sidebar: where it lives, and the usual actions. */
	const tabMenu = (id: TabId, x: number, y: number) => {
		const placed = placeOf(id)
		const open = tabs.get(id)
		if (placed === undefined || open === undefined) return
		// Another profile's shared Favorite in the active grid acts on the source for ownership actions and on
		// this profile's shadow page (when open) for page actions.
		if (open.profile !== current()) {
			if (!sharesFavorites() || placed.zone !== "Favorite" || open.profile.private || open.shared)
				return
			const local =
				open.favoriteKey === undefined
					? undefined
					: current()
							.order.map((row) => tabs.get(row.id))
							.find((each) => each?.shared?.from === open.favoriteKey)
			const url = local !== undefined ? urlOf(local) : (open.pin?.url ?? urlOf(open))
			showMenu(
				"Tab",
				[
					MenuItem.Header({ label: `Shared from ${open.profile.name}` }),
					MenuItem.Action({
						label: `Open in ${open.profile.name}`,
						run: () => select(id),
					}),
					MenuItem.Action({
						label: `Remove from ${open.profile.name}’s Favorites`,
						run: () => moveWithin(open.profile, [id], "Today", 0),
					}),
					MenuItem.Action({ label: "Rename Tab…", run: () => renameTabLater(id) }),
					...(local !== undefined && !atPin(local.pin, urlOf(local))
						? [
								MenuItem.Action({
									label: "Back to Pinned URL",
									run: () => goToPinnedPage(local.id),
								}),
							]
						: []),
					MenuItem.Separator(),
					MenuItem.Action({ label: "Copy Link", run: () => copy(url) }),
					MenuItem.Action({
						label: "Duplicate",
						run: () => void openTab(current(), url, true, "Today"),
					}),
					...(local !== undefined && (local.contents !== null || local.waking !== null)
						? [
								MenuItem.Separator(),
								MenuItem.Action({
									label: "Close Tab",
									run: () => closeAsking(local.id, true),
								}),
							]
						: []),
				],
				x,
				y,
			)
			return
		}
		const toggle = (zone: TabZone) => move(id, placed.zone === zone ? "Today" : zone, Infinity)
		// A tab cannot change sessions, so moving it opens its page in the other profile and closes it here.
		// Nor into or out of the Private profile, whose pages are not to be kept anywhere.
		const others = open.profile.private
			? []
			: profiles.filter((each) => each !== open.profile && !each.private)
		const moveTo: Array<MenuItem> =
			others.length === 0
				? []
				: [
						MenuItem.Submenu({
							label: "Move to Profile",
							items: others.map((other) =>
								MenuItem.Action({
									label: other.name,
									// It shows there once moved, as it did when it moved without asking.
									run: () =>
										moveAcross(
											[id],
											other,
											([moved]) => moved !== undefined && select(moved),
										),
								}),
							),
						}),
					]
		const tree = open.profile.pinnedTree
		const inFolder = placed.zone === "Pinned" ? (parentOf(tree, id) ?? null) : null
		const folderItems: Array<MenuItem> = [
			MenuItem.Action({
				label: "Add to New Folder",
				run: () => {
					// A Pinned tab's new folder takes its place; any other's goes at the top of Pinned.
					const parent = placed.zone === "Pinned" ? (parentOf(tree, id) ?? null) : null
					const siblings = parent === null ? tree : (findFolder(tree, parent)?.children ?? [])
					const at = siblings.findIndex((node) => node.id === id)
					createFolder(open.profile, parent, Math.max(0, at), splitWith(id)?.tabs ?? [id])
				},
			}),
			...(foldersOf(tree).length === 0
				? []
				: [
						MenuItem.Submenu({
							label: "Move to Folder",
							items: foldersOf(tree).map((folder) =>
								MenuItem.Action({
									label: folderPath(tree, folder.id),
									checked: folder.id === inFolder,
									run: () => {
										if (folder.id !== inFolder) movePinnedTab(id, folder.id, Infinity)
									},
								}),
							),
						}),
					]),
			...(inFolder === null
				? []
				: [
						MenuItem.Action({
							label: "Remove from Folder",
							run: () => {
								// It goes just after the outermost folder it was in, at the top of Pinned.
								let outer: FolderId = inFolder
								for (
									let up = parentOf(tree, outer);
									up !== null && up !== undefined;
									up = parentOf(tree, up)
								)
									outer = up
								movePinnedTab(id, null, tree.findIndex((node) => node.id === outer) + 1)
							},
						}),
					]),
		]
		// Split View: beside the page on screen, or apart again. Favorites stay out of splits.
		const split = splitWith(id)
		const anchor = current().activeTabId
		const splittable =
			open.profile === current() &&
			placed.zone !== "Favorite" &&
			anchor !== null &&
			!isShown(id) &&
			placeOf(anchor)?.zone !== "Favorite" &&
			shownIdsOf(current()).length < MAX_SPLIT_TABS
		const splitItems: Array<MenuItem> = [
			...(splittable
				? [MenuItem.Action({ label: "Open in Split View", run: () => splitWithTab(id, "Right") })]
				: []),
			...(split === undefined
				? []
				: [
						MenuItem.Action({
							label: "Separate Split View",
							run: () => separateSplit(open.profile, split.id),
						}),
						...swapItems(id, split.tabs),
					]),
		]
		// As Arc's Archive Tabs Below: the Today tabs under this row go to the Archive, and ⇧⌘T brings them back.
		const below = todayBelow(open.profile.order, open.profile.splits, id).map((placed) => placed.id)
		showMenu(
			"Tab",
			[
				MenuItem.Action({
					label: placed.zone === "Favorite" ? "Remove from Favorites" : "Add to Favorites",
					run: () => toggle("Favorite"),
				}),
				MenuItem.Action({
					label: placed.zone === "Pinned" ? "Unpin Tab" : "Pin Tab",
					run: () => toggle("Pinned"),
				}),
				...folderItems,
				...(placed.zone === "Today"
					? []
					: [
							MenuItem.Action({ label: "Rename Tab…", run: () => renameTabLater(id) }),
							// A row of its own beside Rename…, as in Arc: the page it is on becomes the
							// one it goes back to.
							MenuItem.Action({
								label: "Replace Pinned URL with Current",
								enabled: !atPin(open.pin, urlOf(open)),
								run: () => {
									open.pin = pinOf({
										url: urlOf(open),
										title: titleOf(open),
										favicon: open.favicon,
									})
									open.homing = false
									tabChanged(open.profile)
									publish()
								},
							}),
						]),
				MenuItem.Separator(),
				MenuItem.Action({ label: "Copy Link", run: () => copy(urlOf(open)) }),
				MenuItem.Action({
					label: "Duplicate",
					run: () => void openTab(open.profile, urlOf(open), true, "Today"),
				}),
				...moveTo,
				...(splitItems.length === 0 ? [] : [MenuItem.Separator(), ...splitItems]),
				MenuItem.Separator(),
				MenuItem.Action({
					label: "Close Tab",
					run: () => {
						closingFromSidebar([id])
						closeAsking(id, true)
					},
				}),
				...(below.length === 0
					? []
					: [
							MenuItem.Action({
								label: "Archive Tabs Below",
								run: () => {
									closingFromSidebar(below)
									archive(open.profile, below, "Archived", true)
								},
							}),
						]),
			],
			x,
			y,
		)
	}

	/**
	 * The menu on a tab that is one of several picked with ⌘/⇧-click, as Arc's:
	 * every row acts on all the picks in the clicked tab's profile, in sidebar order. Open in Split View
	 * shows while none of them is in a split already and dims past four panes; Favorites stay out of it.
	 */
	const pickedTabsMenu = (id: TabId, picks: ReadonlyArray<TabId>, x: number, y: number) => {
		const owner = tabs.get(id)?.profile
		if (owner === undefined) return
		const picked = picks.flatMap((each) => {
			const open = tabs.get(each)
			return open === undefined || open.profile !== owner ? [] : [open]
		})
		const ids = picked.map((open) => open.id)
		const count = ids.length
		const others = owner.private ? [] : profiles.filter((each) => each !== owner && !each.private)
		const inSplit = ids.some((each) => splitWith(each) !== undefined)
		// Picks from Pinned and Today together are left out: a split lives in one zone, and would pin the rest.
		const zones = new Set(ids.map((each) => placeOf(each)?.zone))
		const splittable = owner === current() && zones.size === 1 && !zones.has("Favorite")
		const tree = owner.pinnedTree
		const firstPinned = ids.find((each) => placeOf(each)?.zone === "Pinned")
		showMenu(
			"Tabs",
			[
				MenuItem.Action({
					label: "Copy Links",
					run: () => {
						copy(picked.map(urlOf).join("\n"))
						showToast("CopiedLinks")
					},
				}),
				MenuItem.Separator(),
				...(inSplit || !splittable
					? []
					: [
							MenuItem.Action({
								label: "Open in Split View",
								enabled: count <= MAX_SPLIT_TABS,
								run: () => {
									const [lead, ...rest] = ids
									if (lead === undefined) return
									select(lead)
									for (const each of rest) splitWithTab(each, "Right")
								},
							}),
						]),
				MenuItem.Action({
					label: "Duplicate",
					run: () => {
						// Each goes to the top of Today, so the last goes first and they keep their order.
						for (const open of picked.toReversed()) openTab(owner, urlOf(open), false, "Today")
					},
				}),
				...(others.length === 0
					? []
					: [
							MenuItem.Submenu({
								label: "Move to",
								items: others.map((other) =>
									MenuItem.Action({
										label: other.name,
										run: () => moveAcross(ids, other),
									}),
								),
							}),
						]),
				MenuItem.Action({
					label: `New Folder with ${count} Items`,
					run: () => {
						// In the first Pinned pick's place, or at the top of Pinned; a split's tabs go too.
						const parent =
							firstPinned === undefined ? null : (parentOf(tree, firstPinned) ?? null)
						const siblings = parent === null ? tree : (findFolder(tree, parent)?.children ?? [])
						const at =
							firstPinned === undefined
								? 0
								: siblings.findIndex((node) => node.id === firstPinned)
						const together = [...new Set(ids.flatMap((each) => splitWith(each)?.tabs ?? [each]))]
						createFolder(owner, parent, Math.max(0, at), together)
					},
				}),
				MenuItem.Separator(),
				// As Arc's: every pick, Pinned ones too, without asking.
				MenuItem.Action({
					label: "Archive Tabs",
					run: () => {
						closingFromSidebar(ids)
						archive(owner, ids, "Archived", true)
					},
				}),
			],
			x,
			y,
		)
	}

	return {
		tab: tabMenu,
		pickedTabs: pickedTabsMenu,
		folder: folderMenu,
		site: siteMenu,
		navigation: navigationMenu,
	}
}
