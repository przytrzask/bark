/** The state of one profile. Native views, clocks and disk writes belong to the shell. */
import {
	evenSizes,
	MAX_SPLIT_TABS,
	normalSizes,
	type Split,
	type SplitId,
	type SplitOrientation,
	type SplitSide,
	swappedTabs,
	type TabId,
	type TabZone,
	withoutPane,
} from "@bark/protocol"
import { Match } from "effect"
import { findFolder, insertNode, parentOf, type PinnedTree, removeNode, settle, tabNode } from "./pinned.ts"
import {
	gatherTabs,
	insertTab,
	moveTab,
	moveTabs,
	type Placed,
	type SavedHistory,
	withClosed,
	withoutTab,
} from "./tabs.ts"

interface ClosedTab {
	readonly url: string
	readonly title?: string
	readonly favicon?: string | null
	readonly zone: TabZone
	readonly index: number
	readonly history: SavedHistory | null
	/** A closed Favorite or Pinned tab's pin (`landed` `null` when it came to rest on its page). */
	readonly pin?: {
		readonly url: string
		readonly title: string
		readonly favicon: string | null
		readonly landed: string | null
	} | null
}

export interface SidebarState {
	readonly order: ReadonlyArray<Placed>
	readonly pinnedTree: PinnedTree
	readonly activeTabId: TabId | null
	readonly splits: ReadonlyArray<Split>
	readonly closed: ReadonlyArray<ClosedTab>
}
type Draft = { -readonly [K in keyof SidebarState]: SidebarState[K] }
export type BrowserAction =
	| { _tag: "Insert"; id: TabId; zone: TabZone; index: number }
	| { _tag: "Select"; id: TabId }
	/**
	 * Moves `ids` (one tab, or several picked with ⌘/⇧-click, in sidebar order) next to each other into
	 * `zone`, before the tab now at `index` among the zone's tabs that are not moving. Each takes its split.
	 */
	| { _tag: "Move"; ids: ReadonlyArray<TabId>; zone: TabZone; index: number }
	| { _tag: "SetPinned"; tree: PinnedTree; pin?: ReadonlyArray<TabId> }
	| { _tag: "SyncPins"; tree: PinnedTree; removed: ReadonlySet<TabId> }
	| { _tag: "Split"; id: TabId; side: SplitSide; splitId: SplitId }
	| { _tag: "Join"; split: Split }
	| { _tag: "SplitAt"; id: TabId; index: number; orientation: SplitOrientation; splitId: SplitId }
	| { _tag: "Replace"; id: TabId; index: number }
	| { _tag: "Separate"; id: SplitId }
	| { _tag: "Resize"; id: SplitId; sizes: ReadonlyArray<number> }
	| { _tag: "Orient"; id: SplitId; orientation: SplitOrientation }
	| { _tag: "Swap"; a: TabId; b: TabId }
	| { _tag: "Leave"; id: TabId }
	| { _tag: "Group"; joining: ReadonlyArray<TabId>; members: ReadonlyArray<TabId> }
	/** `next`, when given, is what shows in place of a closing active tab that is not in a split. */
	| { _tag: "Close"; id: TabId; keep: boolean; closed?: ClosedTab; next?: TabId | null }
	| { _tag: "Reopen"; id: TabId; closed?: ClosedTab }
	| { _tag: "ForgetClosed" }
	| { _tag: "Restore"; state: Omit<SidebarState, "order"> }

const zoneOf = (state: SidebarState, id: TabId) => state.order.find((row) => row.id === id)?.zone
const withZone = (placed: Placed, zone: TabZone): Placed => ({ ...placed, zone })

export const shownIdsOf = (state: SidebarState): ReadonlyArray<TabId> => {
	const id = state.activeTabId
	return id === null ? [] : (state.splits.find((split) => split.tabs.includes(id))?.tabs ?? [id])
}

/**
 * Brings the profile's Pinned tree and its order into step after either changed (`pinned.ts`), and
 * keeps each split one row (`keepSplitsWhole`).
 */
const settlePinned = (owner: Draft) => {
	const settled = settle(owner.pinnedTree, owner.order)
	owner.pinnedTree = settled.tree
	owner.order = settled.order
	keepSplitsWhole(owner)
}

/**
 * Keeps each split one row: its tabs in one zone, next to each other in the split's order, and in
 * Pinned in one folder. What moved one of them alone (a folder made of it, an agent's group, a drop
 * on a folder) takes the rest along to where the first of them in the sidebar now is. A tab that went
 * to Favorites leaves its split.
 */
const keepSplitsWhole = (owner: Draft) => {
	for (const split of Array.from(owner.splits))
		for (const id of split.tabs) if (zoneOf(owner, id) === "Favorite") leaveSplit(owner, id)
	for (const split of owner.splits) {
		const at = split.tabs.map((id) => owner.order.findIndex((placed) => placed.id === id))
		const first = owner.order[Math.min(...at)]
		if (first === undefined || at.includes(-1)) continue
		const zones = new Set(split.tabs.map((id) => zoneOf(owner, id)))
		const together = at.every((place, index) => place === (at[0] ?? 0) + index)
		if (zones.size === 1 && together && (first.zone !== "Pinned" || siblingsInTree(owner, split.tabs)))
			continue
		owner.order = gatherTabs(owner.order, split.tabs, first.zone, first.id, withZone)
		if (first.zone === "Pinned") placeSplitInTree(owner, split.tabs, first.id)
	}
}

/** Whether the tabs sit next to each other, in this order, among one folder's children (or the top's). */
const siblingsInTree = (owner: Draft, ids: ReadonlyArray<TabId>) => {
	const parent = parentOf(owner.pinnedTree, ids[0] ?? "")
	if (parent === undefined) return false
	const siblings =
		parent === null ? owner.pinnedTree : (findFolder(owner.pinnedTree, parent)?.children ?? [])
	const at = siblings.findIndex((node) => node.id === ids[0])
	return ids.every((id, index) => siblings[at + index]?.id === id)
}

/**
 * Puts a Pinned split's tabs in the tree as one, in the split's order, where `lead` is: its place in
 * the tree, or, when it is not in it yet, the place `settle` gives a lone tab there. Placing them one
 * by one, `settle` could part them across a folder's edge. The order then follows the tree.
 */
const placeSplitInTree = (owner: Draft, members: ReadonlyArray<TabId>, lead: TabId) => {
	const rest = members.filter((id) => id !== lead)
	let tree = rest.reduce((next, id) => removeNode(next, id).tree, owner.pinnedTree)
	tree = settle(
		tree,
		owner.order.filter((placed) => !rest.includes(placed.id)),
	).tree
	const parent = parentOf(tree, lead) ?? null
	const siblings = parent === null ? tree : (findFolder(tree, parent)?.children ?? [])
	const at = Math.max(
		0,
		siblings.findIndex((node) => node.id === lead),
	)
	tree = removeNode(tree, lead).tree
	tree = members.reduce((next, id, index) => insertNode(next, parent, at + index, tabNode(id)), tree)
	const settled = settle(tree, owner.order)
	owner.pinnedTree = settled.tree
	owner.order = settled.order
}

/** The pane that takes the focus when `id` leaves its split: the next one, or the one before the last. */
const neighbourIn = (split: Split | undefined, id: TabId) => {
	const neighbours = split?.tabs.filter((tab) => tab !== id) ?? []
	return neighbours[Math.min(split?.tabs.indexOf(id) ?? 0, neighbours.length - 1)]
}

/** Takes the tab out of its split; a split left with one tab is no more. */
const leaveSplit = (owner: Draft, id: TabId) => {
	const split = owner.splits.find((each) => each.tabs.includes(id))
	if (split === undefined) return
	const rest = split.tabs.filter((tab) => tab !== id)
	const first = rest[0]
	if (rest.length < 2 || first === undefined) {
		owner.splits = owner.splits.filter((each) => each !== split)
		return
	}
	const kept = { ...split, tabs: rest, sizes: withoutPane(split.sizes, split.tabs.indexOf(id)) }
	owner.splits = owner.splits.map((each) => (each === split ? kept : each))
	// The rest stay one row in the sidebar; the tab that left goes after it.
	const zone = zoneOf(owner, first)
	if (zone !== undefined) owner.order = gatherTabs(owner.order, rest, zone, first, withZone)
}

const move = (owner: Draft, { ids, zone, index }: Extract<BrowserAction, { _tag: "Move" }>) => {
	const known = ids.filter((id) => zoneOf(owner, id) !== undefined)
	if (known.length === 0) return
	if (zone === "Favorite") for (const id of known) leaveSplit(owner, id)
	// Each tab takes its split along, the split's tabs in their order where the first of them is picked.
	const together = [
		...new Set(
			known.flatMap((id) => owner.splits.find((split) => split.tabs.includes(id))?.tabs ?? [id]),
		),
	]
	const pinnedIds = (order: ReadonlyArray<Placed>) =>
		order.flatMap((placed) => (placed.zone === "Pinned" ? [placed.id] : [])).join(" ")
	const next = moveTabs(owner.order, together, zone, index, withZone)
	// A Pinned tab moved somewhere else in Pinned leaves the tree, so `settle` places it again
	// where the order now has it; one that stays where it was keeps its folder.
	const replaced = zone === "Pinned" && pinnedIds(next) !== pinnedIds(owner.order)
	if (replaced) for (const each of together) owner.pinnedTree = removeNode(owner.pinnedTree, each).tree
	owner.order = next
	// A split goes where one tab would, as one.
	const lead = together[0]
	const oneSplit = owner.splits.some(
		(split) => split.tabs.length === together.length && split.tabs.every((tab) => together.includes(tab)),
	)
	if (replaced && together.length > 1 && lead !== undefined && oneSplit)
		placeSplitInTree(owner, together, lead)
	settlePinned(owner)
}
/**
 * Shows `id` in Split View with the active tab: a new pane at `index` among the panes on screen (the end
 * for `Infinity`), joining the active tab's split or making one laid out `orientation` with it. A split
 * keeps its own orientation. The tab leaves any other split; already in this one, it moves to `index`.
 */
const splitTab = (
	profile: Draft,
	{ id, index, orientation, splitId }: Extract<BrowserAction, { _tag: "SplitAt" }>,
) => {
	const anchor = profile.activeTabId
	if (anchor === null) return
	const zone = zoneOf(profile, anchor)
	if (
		zone === undefined ||
		zone === "Favorite" ||
		zoneOf(profile, id) === "Favorite" ||
		zoneOf(profile, id) === undefined
	)
		return
	const current = profile.splits.find((split) => split.tabs.includes(anchor))
	const members = current?.tabs ?? [anchor]
	const others = members.filter((tab) => tab !== id)
	const first = others[0]
	if (first === undefined) return
	const from = members.indexOf(id)
	const reordering = from >= 0
	if (!reordering && members.length >= MAX_SPLIT_TABS) return
	if (!reordering) leaveSplit(profile, id)
	// The place among the others: past the tab's own place, one less.
	const at = Math.min(others.length, Math.max(0, reordering && index > from ? index - 1 : index))
	const next = [...others.slice(0, at), id, ...others.slice(at)]
	const shareOf = (tab: TabId) => current?.sizes[current.tabs.indexOf(tab)] ?? 0
	const split: Split = {
		id: current?.id ?? splitId,
		tabs: next,
		sizes: reordering ? normalSizes(next.map(shareOf), next.length) : evenSizes(next.length),
		orientation: current?.orientation ?? orientation,
	}
	profile.splits =
		current === undefined
			? [...profile.splits, split]
			: profile.splits.map((each) => (each === current ? split : each))
	gatherSplit(profile, next, zone, first)
}

/** Keeps a split's tabs one row in the sidebar, in its order, where its tab `at` is. */
const gatherSplit = (owner: Draft, members: ReadonlyArray<TabId>, zone: TabZone, at: TabId) => {
	owner.order = gatherTabs(owner.order, members, zone, at, withZone)
	if (zone === "Pinned") placeSplitInTree(owner, members, at)
	settlePinned(owner)
}

/**
 * The tab takes the place of the pane at `index` of the split on screen, which goes back to the sidebar
 * as a tab of its own; the place keeps its share. A tab already in the split trades places with it.
 */
const replacePane = (profile: Draft, { id, index }: Extract<BrowserAction, { _tag: "Replace" }>) => {
	const anchor = profile.activeTabId
	const current = anchor === null ? undefined : profile.splits.find((split) => split.tabs.includes(anchor))
	const replaced = current?.tabs[index]
	const zone = anchor === null ? undefined : zoneOf(profile, anchor)
	const joining = zoneOf(profile, id)
	if (current === undefined || replaced === undefined || replaced === id || zone === undefined) return
	if (joining === undefined || joining === "Favorite") return
	if (current.tabs.includes(id)) {
		const tabs = swappedTabs(current.tabs, id, replaced)
		if (tabs === undefined) return
		profile.splits = profile.splits.map((split) => (split === current ? { ...split, tabs } : split))
		gatherSplit(profile, tabs, zone, replaced)
		return
	}
	leaveSplit(profile, id)
	const tabs = current.tabs.map((tab) => (tab === replaced ? id : tab))
	const stayed = current.tabs.find((tab) => tab !== replaced)
	profile.splits = profile.splits.map((split) => (split.id === current.id ? { ...split, tabs } : split))
	if (stayed !== undefined) gatherSplit(profile, tabs, zone, stayed)
}

/**
 * Makes a split of tabs already in the sidebar, as an import brings one over: in their order, at their
 * shares, where the first of them is. Only tabs of one zone that is not Favorites, in no split yet, and
 * two to `MAX_SPLIT_TABS` of them, make one.
 */
const joinTabs = (owner: Draft, { split }: Extract<BrowserAction, { _tag: "Join" }>) => {
	const zones = new Set(split.tabs.map((id) => zoneOf(owner, id)))
	const [zone] = zones
	const first = split.tabs[0]
	if (
		first === undefined ||
		zone === undefined ||
		zone === "Favorite" ||
		zones.size !== 1 ||
		new Set(split.tabs).size !== split.tabs.length ||
		split.tabs.length < 2 ||
		split.tabs.length > MAX_SPLIT_TABS ||
		owner.splits.some((each) => each.id === split.id || each.tabs.some((id) => split.tabs.includes(id)))
	)
		return
	owner.splits = [
		...owner.splits,
		{
			id: split.id,
			tabs: split.tabs,
			sizes: normalSizes(split.sizes, split.tabs.length),
			orientation: split.orientation,
		},
	]
	gatherSplit(owner, split.tabs, zone, first)
}

const groupTabs = (owner: Draft, { joining, members }: Extract<BrowserAction, { _tag: "Group" }>) => {
	for (const tab of joining) leaveSplit(owner, tab)
	const today = () => owner.order.filter((placed) => placed.zone === "Today")
	const together = [...members]
	for (const tab of joining) {
		// `moveTab` counts the index among the zone's other tabs.
		const others = today().filter((placed) => placed.id !== tab)
		const last = others.filter((placed) => together.includes(placed.id)).at(-1)
		const index = last === undefined ? 0 : others.findIndex((placed) => placed.id === last.id) + 1
		owner.order = moveTab(owner.order, tab, "Today", index, withZone)
		together.push(tab)
	}
	// A Pinned tab that joined left Pinned, and so its folder.
	settlePinned(owner)
}

/** Each operation edits only a shallow draft. All arrays and tree nodes are replaced immutably. */
export const reduce = (state: SidebarState, action: BrowserAction): SidebarState => {
	const next: Draft = { ...state }
	Match.value(action).pipe(
		Match.tag("Insert", ({ id, zone, index }) => {
			if (zoneOf(state, id) !== undefined) return
			next.order = insertTab(state.order, { id, zone }, index)
			if (zone !== "Pinned") return
			// After the other Pinned tabs it goes at the end of the tree's top, where `settle` would put it.
			const at = next.order.findLastIndex((placed) => placed.zone === "Pinned")
			if (next.order[at]?.id === id && next.order[at - 1]?.zone === "Pinned") {
				next.pinnedTree = [...state.pinnedTree, tabNode(id)]
				keepSplitsWhole(next)
			} else settlePinned(next)
		}),
		Match.tag("Select", ({ id }) => {
			if (zoneOf(state, id) !== undefined) next.activeTabId = id
		}),
		Match.tag("Move", (a) => move(next, a)),
		Match.tag("SetPinned", ({ tree, pin }) => {
			if (pin)
				next.order = state.order.map((row) => (pin.includes(row.id) ? withZone(row, "Pinned") : row))
			next.pinnedTree = tree
			settlePinned(next)
		}),
		Match.tag("SyncPins", ({ tree, removed }) => {
			next.pinnedTree = tree
			next.order = state.order.map((row) => (removed.has(row.id) ? withZone(row, "Today") : row))
			settlePinned(next)
			next.activeTabId ??= next.order[0]?.id ?? null
		}),
		Match.tag("Join", (a) => joinTabs(next, a)),
		Match.tag("Split", ({ id, side, splitId }) =>
			splitTab(next, {
				_tag: "SplitAt",
				id,
				index: side === "Left" ? 0 : Infinity,
				orientation: "Horizontal",
				splitId,
			}),
		),
		Match.tag("SplitAt", (a) => splitTab(next, a)),
		Match.tag("Replace", (a) => replacePane(next, a)),
		Match.tag("Separate", ({ id }) => {
			if (state.splits.some((split) => split.id === id))
				next.splits = state.splits.filter((split) => split.id !== id)
		}),
		Match.tag("Resize", ({ id, sizes }) => {
			const target = state.splits.find((split) => split.id === id)
			if (!target || target.tabs.length !== sizes.length) return
			next.splits = state.splits.map((split) =>
				split === target ? { ...split, sizes: normalSizes(sizes, sizes.length) } : split,
			)
		}),
		Match.tag("Orient", ({ id, orientation }) => {
			if (state.splits.some((split) => split.id === id && split.orientation !== orientation))
				next.splits = state.splits.map((split) =>
					split.id === id ? { ...split, orientation } : split,
				)
		}),
		Match.tag("Swap", ({ a, b }) => {
			const target = state.splits.find((split) => split.tabs.includes(a))
			const tabs = target === undefined ? undefined : swappedTabs(target.tabs, a, b)
			if (target === undefined || tabs === undefined) return
			next.splits = state.splits.map((split) => (split === target ? { ...split, tabs } : split))
			// The split stays one row, its tabs in their new order.
			const zone = zoneOf(state, a)
			if (zone !== undefined) gatherSplit(next, tabs, zone, a)
		}),
		Match.tag("Leave", ({ id }) => {
			const split = state.splits.find((each) => each.tabs.includes(id))
			leaveSplit(next, id)
			settlePinned(next)
			// The focused pane leaving hands the focus to its neighbour, so the split stays on screen.
			if (state.activeTabId === id) next.activeTabId = neighbourIn(split, id) ?? id
		}),
		Match.tag("Group", (a) => groupTabs(next, a)),
		Match.tag("Close", ({ id, keep, closed, next: shown }) => {
			if (zoneOf(state, id) === undefined) return
			const split = state.splits.find((each) => each.tabs.includes(id))
			const after = withoutTab(state.order, state.activeTabId, id)
			if (!keep) {
				next.order = after.order
				if (closed) next.closed = withClosed(state.closed, closed)
			}
			leaveSplit(next, id)
			if (!keep) settlePinned(next)
			if (state.activeTabId === id)
				next.activeTabId = neighbourIn(split, id) ?? (shown === undefined ? after.activeTabId : shown)
		}),
		Match.tag("Reopen", ({ id, closed = state.closed.at(-1) }) => {
			if (!closed || zoneOf(state, id) === undefined) return
			next.closed = state.closed.filter((each) => each !== closed)
			next.pinnedTree = removeNode(state.pinnedTree, id).tree
			next.order = moveTab(state.order, id, closed.zone, closed.index, withZone)
			settlePinned(next)
		}),
		Match.tag("ForgetClosed", () => {
			next.closed = []
		}),
		Match.tag("Restore", ({ state: restored }) => {
			Object.assign(next, restored)
			settlePinned(next)
		}),
		Match.exhaustive,
	)
	return next
}

export interface ChangeSet {
	readonly revision: number
	readonly tabs: boolean
	readonly closed: boolean
	readonly selection: boolean
	/** The sidebar before a pin left Favorites or Pinned for Today or was removed. */
	readonly pinsBefore?: SidebarState
}

const pinCount = (state: SidebarState) =>
	state.order.reduce((n, row) => (row.zone === "Today" ? n : n + 1), 0)

export const makeBrowserStore = (changed: (changes: ChangeSet) => void) => {
	let state: SidebarState = { order: [], pinnedTree: [], activeTabId: null, splits: [], closed: [] }
	let revision = 0
	return {
		get state() {
			return state
		},
		dispatch(action: BrowserAction) {
			const before = state
			const next = reduce(before, action)
			const selection = before.activeTabId !== next.activeTabId
			const tabs =
				selection ||
				before.order !== next.order ||
				before.pinnedTree !== next.pinnedTree ||
				before.splits !== next.splits
			const closed = before.closed !== next.closed
			if (!tabs && !closed) return false
			state = next
			// A split or a group can move several pins to Today in a single action.
			const lostPins =
				before.order !== next.order &&
				action._tag !== "Insert" &&
				action._tag !== "Restore" &&
				pinCount(next) < pinCount(before)
			changed({
				revision: ++revision,
				tabs,
				closed,
				selection,
				pinsBefore: lostPins ? before : undefined,
			})
			return true
		},
	}
}
