import { describe, expect, it } from "vitest"
import { Deferred, Effect, Exit, Fiber, Layer, Option, Stream, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Desktop } from "@bark/engine/desktop"
import { type Download as EngineDownload, DownloadEvent, Engine, type Page, PageEvent } from "@bark/engine"
import { savedHistory, savedTabs } from "../../saved.ts"
import {
	actionAvailable,
	applyBrowserUpdate,
	BrowserUpdate,
	type BrowserSnapshot,
	type Download,
	LITTLE_ARC_TOOLBAR_HEIGHT,
	ModManifest,
	type Tab,
	TabId,
	ShellCommand,
	VisitPage,
} from "@bark/protocol"
import { Channel } from "@bark/protocol/channels"
import { join } from "node:path"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import type { Browser } from "../../browser.ts"
import { makeUiUpdates } from "../../ui-updates.ts"
import { webAddress } from "../../web-address.ts"
import { makeDownloads } from "./downloads.ts"
import { openMenuLink } from "../../menu-link.ts"
import { memoryEngine } from "./memory.ts"
import { storeIdOf } from "../webkit/engine.ts"
import { memoryBrowser, withBrowser } from "./test-browser.ts"
import { systemAppearance } from "../../rune/Appearance.ts"
import { Event } from "./transport.ts"
import { makeView } from "./view.ts"

const decode = Schema.decodeUnknownSync(BrowserUpdate)

describe("Browser on the portable host", () => {
	it.each(["linux", "win32"] as const)(
		"keeps %s chrome separate from a single Chromium engine",
		(platform) =>
			withBrowser(
				(browser, chrome, _engine, _root, desktop, chromium) =>
					Effect.gen(function* () {
						const { page } = yield* loadedTab(browser, "https://desktop.example/")
						expect(desktop.platform).toBe(platform)
						expect(chromium.commands).toContainEqual(
							expect.objectContaining({ op: "create", id: page.id }),
						)
						expect(chrome.commands.some((c) => c.op === "create")).toBe(false)
						expect(chrome.commands.some((c) => c.op === "window")).toBe(true)
						expect(chromium.commands.some((c) => c.op === "window")).toBe(false)
					}),
				{ engines: ["Chromium"], desktop: { platform } },
			),
	)
	it.each([
		{ platform: "darwin", drawn: true, inspector: false },
		{ platform: "win32", drawn: false, inspector: true },
		{ platform: "linux", drawn: true, inspector: true },
	])(
		"runs the same tab lifecycle on $platform with independent window and engine features",
		({ platform, drawn, inspector }) =>
			withBrowser(
				(browser, memory) =>
					Effect.gen(function* () {
						const first = yield* loadedTab(browser, "https://a.example/")
						const second = yield* loadedTab(browser, "https://b.example/")
						browser.run(ShellCommand.cases.CloseTab.make({ id: second.id }))
						// Out of sight at once, while its page has its say; the page goes once it lets go.
						expect(browser.state().tabs.some((tab) => tab.id === second.id)).toBe(false)
						expect(browser.activeTabId()).toBe(first.id)
						yield* until(() => second.page.isDestroyed())
						const state = browser.state()
						expect(state.tabs.map((tab) => tab.id)).toContain(first.id)
						expect(state.tabs.map((tab) => tab.id)).not.toContain(second.id)
						expect(state).toMatchObject({
							platform,
							revealLabel: "Locate file",
							windowButtons: drawn ? "Windows" : "System",
							addressBar: drawn ? "Unified" : "Sidebar",
						})
						expect(actionAvailable("ChangeAppIcon", state)).toBe(true)
						expect(actionAvailable("OpenDevTools", state)).toBe(inspector)
						expect(actionAvailable("OpenUiDevTools", state)).toBe(false)
						expect(actionAvailable("ToggleAgentControl", state)).toBe(false)
						const main = memory.commands.find((cmd) => cmd.op === "window")
						expect(main?.role).toBe("main")
						expect(main?.shortcuts.includes("⌥⌘I")).toBe(inspector)
						expect(main?.shortcuts).not.toContain("⌥⇧⌘I")
						const sidebar = state.sidebarVisible
						memory.emit({ _tag: "Shortcut", id: main!.id, key: "ToggleSidebar" })
						expect(browser.state().sidebarVisible).toBe(sidebar)
						memory.emit({ _tag: "Shortcut", id: main!.id, key: "⌘S" })
						expect(browser.state().sidebarVisible).toBe(!sidebar)
						expect(memory.commands.filter((cmd) => cmd.op === "createUi")).toEqual(
							expect.arrayContaining([
								{ op: "createUi", role: "main", id: expect.any(Number) },
								{ op: "createUi", role: "overlay", id: expect.any(Number) },
							]),
						)
					}),
				{
					desktop: {
						platform,
						drawsWindowButtons: drawn,
						revealLabel: "Locate file",
						setDockIcon: () => true,
					},
					features: inspector ? ["DevTools"] : [],
				},
			),
	)

	it("reserves only Little Arc keys and routes menu actions to its focused page", () =>
		withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					const { page } = yield* loadedTab(browser, "https://a.example/")
					const windows = () => memory.commands.filter((cmd) => cmd.op === "window")
					const main = windows().find((cmd) => cmd.role === "main")!
					memory.emit({ _tag: "Shortcut", id: main.id, key: "⌃⌥⌘N" })
					const little = windows().find((cmd) => cmd.role === "little")!
					expect([...little.shortcuts].sort()).toEqual(
						["⌘O", "⇧⌘O", "⌘W", "⌘R", "⇧⌘C", "⌘[", "⌘]", "⌘+", "⌘-", "⌘0"].sort(),
					)
					const target = memory.commands.findLast((cmd) => cmd.op === "create")!.id
					expect(target).not.toBe(page.id)
					memory.emit({ _tag: "Key", id: little.id, active: true })
					browser.runUserAction("Reload", "Menu")
					expect(memory.commands.findLast((cmd) => cmd.op === "reload")?.id).toBe(target)
					memory.emit({ _tag: "Shortcut", id: little.id, key: "⌘O" })
					yield* until(() => browser.state().littleArcs.length === 0)
					expect(browser.contentsOf(browser.activeTabId()!)?.id).toBe(target)
				}),
			{ desktop: { prefersReducedMotion: () => true }, features: ["DevTools"] },
		))

	it("uses numbered keys for tabs and profiles and keeps private URLs out of Little Arcs", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const firstProfile = browser.state().activeProfileId
				yield* loadedTab(browser, "https://a.example/")
				yield* loadedTab(browser, "https://b.example/")
				const order = browser.state().tabs.map((tab) => tab.id)
				const main = memory.commands.find((cmd) => cmd.op === "window")!
				const press = (key: string) => memory.emit({ _tag: "Shortcut", id: main.id, key })
				press("⌘2")
				expect(browser.activeTabId()).toBe(order[1])
				press("⌘1")
				expect(browser.activeTabId()).toBe(order[0])
				press("⌘9")
				expect(browser.activeTabId()).toBe(order.at(-1))
				browser.runUserAction("NewProfile", "Ui")
				yield* until(() => browser.state().activeProfileId !== firstProfile)
				press("⌃1")
				expect(browser.state().activeProfileId).toBe(firstProfile)
				browser.runUserAction("NewPrivateProfile", "Ui")
				yield* until(() => browser.privateOnScreen())
				browser.openTab("https://private.example/", true, "Today")
				yield* until(() => browser.state().tabs.some((tab) => tab.title === "private.example"))
				press("⌃⌥⌘N")
				expect(memory.commands.filter((cmd) => cmd.op === "window")).toEqual([main])
			}),
		))

	it("brings back the tabs closed from the sidebar with ⌘Z, one close at a time", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const main = memory.commands.find((cmd) => cmd.op === "window")!
				const keys = () => {
					const sent = memory.commands.findLast(
						(cmd) => cmd.op === "shortcuts" && cmd.id === main.id,
					)
					return sent?.op === "shortcuts" ? sent : undefined
				}
				const bound = () => keys()?.shortcuts.includes("⌘Z") === true
				const press = () => memory.emit({ _tag: "Shortcut", id: main.id, key: "⌘Z" })
				const urls = () => browser.state().tabs.map((tab) => tab.url)
				const close = (id: TabId) =>
					Effect.gen(function* () {
						browser.run(ShellCommand.cases.CloseTab.make({ id }))
						yield* until(() => browser.contentsOf(id) === undefined)
					})
				const a = yield* loadedTab(browser, "https://a.example/")
				const b = yield* loadedTab(browser, "https://b.example/")
				const c = yield* loadedTab(browser, "https://c.example/")
				const before = urls()
				expect(bound()).toBe(false)

				yield* close(b.id)
				yield* close(a.id)
				yield* until(bound)
				// The page's first: what was typed there is undone before a tab comes back.
				expect(keys()).toMatchObject({ pageFirst: expect.arrayContaining(["⌘Z"]) })
				press()
				expect(urls()).toEqual(before.filter((url) => url !== "https://b.example/"))
				press()
				expect(urls()).toEqual(before)
				yield* until(() => !bound())

				// A press into a page gives ⌘Z back to it, and ⇧⌘T still has the tab.
				yield* close(c.id)
				yield* until(bound)
				const shown = browser.contentsOf(browser.activeTabId()!)!
				memory.emit({
					_tag: "Pressed",
					id: shown.id,
					shift: false,
					alt: false,
					meta: false,
					ctrl: false,
				})
				yield* until(() => !bound())
				browser.runUserAction("ReopenClosedTab", "Ui")
				expect(urls()).toEqual(before)
			}),
		))

	it.each(["shortcut", "removal"])(
		"closes a detached mod on %s and leaves the active tab alone",
		(reason) =>
			withBrowser((browser, memory) =>
				Effect.gen(function* () {
					const { id } = yield* loadedTab(browser, "https://a.example/")
					const manifest = yield* Schema.decodeEffect(Schema.fromJsonString(ModManifest))(
						readFileSync(
							join(
								import.meta.dirname,
								"../../../../../packages/mod-ui/examples/focus/bark.focus.bark.json",
							),
							"utf8",
						),
					)
					const profile = browser.state().activeProfileId
					browser.run({ _tag: "SaveMod", profile, manifest })
					yield* until(() => browser.state().mods.some((mod) => mod.manifest.id === manifest.id))
					browser.run({
						_tag: "OpenModCommand",
						profile,
						id: manifest.id,
						command: "sessions",
						detach: true,
					})
					const panel = memory.commands
						.filter((cmd) => cmd.op === "window")
						.find((cmd) => cmd.role === "mod")!
					expect(panel.shortcuts).toEqual(["⌘W"])
					if (reason === "shortcut") {
						memory.emit({ _tag: "Key", id: panel.id, active: true })
						memory.emit({ _tag: "Shortcut", id: panel.id, key: "⌘W" })
					} else {
						browser.run({ _tag: "RemoveMod", profile, id: manifest.id })
						yield* until(() =>
							memory.commands.some((cmd) => cmd.op === "close" && cmd.id === panel.id),
						)
					}
					expect(
						memory.commands.filter((cmd) => cmd.op === "close" && cmd.id === panel.id),
					).toHaveLength(1)
					expect(browser.activeTabId()).toBe(id)
				}),
			),
	)

	it("toggles the same sheet and replaces the palette when its mode changes", () =>
		withBrowser((browser) =>
			Effect.sync(() => {
				for (const action of [
					"ShowSettings",
					"ShowShortcuts",
					"ShowArchive",
					"ShowHistory",
					"SendFeedback",
				] as const) {
					browser.runUserAction(action, "Ui")
					expect(browser.state().overlay).not.toBeNull()
					browser.runUserAction(action, "Ui")
					expect(browser.state().overlay).toBeNull()
				}
				browser.runUserAction("NewTab", "Ui")
				expect(browser.state().overlay).toMatchObject({ _tag: "Palette", mode: "NewTab" })
				browser.runUserAction("OpenLocation", "Ui")
				expect(browser.state().overlay).toMatchObject({ _tag: "Palette", mode: "CurrentTab" })
				browser.runUserAction("OpenLocation", "Ui")
				expect(browser.state().overlay).toBeNull()
			}),
		))

	it("names one WebKit store per profile and browser folder", () => {
		const store = storeIdOf("/profiles/bark", "default")
		expect(store).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
		expect(storeIdOf("/profiles/bark", "default")).toBe(store)
		expect(storeIdOf("/profiles/dev", "default")).not.toBe(store)
		expect(storeIdOf("/profiles/bark", "work")).not.toBe(store)
	})

	it("only hands off web addresses without embedded credentials", () => {
		for (const url of [
			"file:///tmp/a",
			"bark://settings",
			"javascript:void(0)",
			"https://a:b@example.com",
			"data:text/html,test",
			"invalid",
		]) {
			expect(webAddress(url)).toBeUndefined()
		}
		expect(webAddress("http://localhost:3000/path?q=1#test")?.href).toBe(
			"http://localhost:3000/path?q=1#test",
		)
	})

	it("opts in to beta updates and can return to stable", () =>
		withBrowser((browser) =>
			Effect.sync(() => {
				expect(browser.state().betaUpdates).toBe(false)
				browser.run(ShellCommand.cases.SetBetaUpdates.make({ enabled: true }))
				expect(browser.state().betaUpdates).toBe(true)
				browser.run(ShellCommand.cases.SetBetaUpdates.make({ enabled: false }))
				expect(browser.state().betaUpdates).toBe(false)
			}),
		))

	it("resamples memory, protects splits, agents and busy pages, then wakes with history", () => {
		let available = 4 * 1024 ** 3
		const frozen = new Set<number>()
		const runtime = memoryBrowser().pipe(
			Layer.updateService(Desktop, (desktop) => ({
				...desktop,
				memory: () => ({ total: 8 * 1024 ** 3, available }),
			})),
			Layer.updateService(Engine, (engine) => ({
				...engine,
				createPageView: (session) => {
					const view = engine.createPageView(session)
					const { page } = view
					return {
						...view,
						page: {
							...page,
							inUse: Effect.sync(() => (page.url().includes("draft.example") ? ["Typed"] : [])),
							isDevToolsOpen: () => page.url().includes("inspect.example"),
							freezing: Option.some({
								isFrozen: () => frozen.has(page.id),
								freeze: () => {
									frozen.add(page.id)
								},
								resume: () => {
									frozen.delete(page.id)
								},
							}),
						},
					}
				},
			})),
			Layer.provideMerge(TestClock.layer()),
		)
		return withBrowser(
			(browser) =>
				Effect.gen(function* () {
					const open = (site: string) =>
						browser.openTab("https://" + site + ".example/", true, "Today")
					const cold = open("first")
					const page = browser.contentsOf(cold)!
					yield* Effect.yieldNow
					yield* page.loadAndWait("https://second.example/")
					const draft = open("draft")
					const inspect = open("inspect")
					const driven = open("agent")
					browser.setAgent({ clients: 1, driving: [driven] })
					const left = open("left")
					const right = open("right")
					browser.run(ShellCommand.cases.SplitWithTab.make({ id: left, side: "Left" }))
					yield* Effect.yieldNow
					yield* TestClock.adjust("5 minutes")
					expect(frozen.has(page.id)).toBe(true)
					expect(page.isDestroyed()).toBe(false)
					browser.setAgent({ clients: 1, driving: [driven, cold] })
					expect(frozen.has(page.id)).toBe(false)
					browser.setAgent({ clients: 1, driving: [driven] })
					available = 0
					yield* TestClock.adjust("1 minute")
					// Each page is asked what it is in the middle of before it sleeps.
					yield* Effect.yieldNow
					expect(page.isDestroyed()).toBe(true)
					const tabs = browser.state().tabs
					for (const id of [draft, inspect, driven, left, right])
						expect(tabs.find((tab) => tab.id === id)?.asleep).toBe(false)
					expect(tabs.find((tab) => tab.id === cold)).toMatchObject({
						asleep: true,
						url: "https://second.example/",
						canGoBack: true,
					})
					browser.select(cold)
					expect(browser.state().tabs.find((tab) => tab.id === cold)).toMatchObject({
						asleep: false,
						waking: true,
					})
					const restored = browser.contentsOf(cold)!
					yield* Effect.yieldNow
					expect(restored.url()).toBe("https://second.example/")
					restored.goBack()
					yield* Effect.yieldNow
					expect(restored.url()).toBe("https://first.example/")
				}),
			{ runtime },
		)
	})
	it("keeps all pins before a batch of removals, without Today or navigation history", () =>
		withBrowser(
			(browser, _memory, _engine, root) =>
				Effect.gen(function* () {
					const [first, second] = browser.state().tabs
					const page = browser.contentsOf(first!.id)!
					while (page.isLoading()) yield* Effect.sleep(1)
					yield* page.loadAndWait("https://changed.example/")
					// The transport has finished. Let the browser consume its navigation events before closing.
					yield* Effect.yieldNow
					expect(page.history().entries).toHaveLength(2)
					browser.openTab("https://unrelated.example/", true, "Today")
					browser.close(first!.id)
					browser.close(second!.id)
					// Its pages run their `unload` first (`guardPages`), and then the browser quits, saving.
					browser.window.close()
					yield* until(() => existsSync(join(root, savedHistory.name)))
					const visits = savedHistory.read(readFileSync(join(root, savedHistory.name), "utf8"))
					expect(visits.some((visit) => visit.url === "https://changed.example/")).toBe(true)
					const previous = savedTabs.read(readFileSync(join(root, "pinned-recovery.json"), "utf8"))
					expect(previous).toMatchObject([
						{ zone: "Pinned", url: "https://changed.example/" },
						{ zone: "Pinned", url: "https://example.org/1" },
					])
					expect(previous.some((entry) => "history" in entry)).toBe(false)
					expect(savedTabs.read(readFileSync(join(root, savedTabs.name), "utf8"))).toMatchObject([
						{ zone: "Today" },
					])
				}),
			{ pins: 2 },
		))
	it("sends a bounded settings change with 1,000 pinned tabs and resyncs only the requesting view", () =>
		withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					const messages = () =>
						memory.commands.flatMap((cmd) =>
							cmd.op === "message" && cmd.channel === Channel.state
								? [{ id: cmd.id, update: decode(cmd.payload) }]
								: [],
						)
					const view = memory.commands.find((cmd) => cmd.op === "ui")!
					// Wait for the restored document's title and loading status to reach both views.
					const settled = () => {
						const latest = new Map<number, BrowserSnapshot | undefined>()
						for (const { id, update } of messages())
							latest.set(id, applyBrowserUpdate(latest.get(id), update))
						return (
							latest.size === 2 &&
							[...latest.values()].every((item) => {
								const first = item?.state.tabs[0]
								return (
									item?.state.tabs.length === 1000 &&
									first?.title === "example.org" &&
									!first.loading &&
									!first.waking
								)
							})
						)
					}
					while (!settled()) yield* Effect.sleep(10)
					memory.commands.length = 0
					browser.runUserAction("ToggleSidebar", "Ui")
					while (messages().length < 2) yield* Effect.sleep(10)
					const sent = messages()
					expect(sent).toHaveLength(2)
					for (const { update } of sent) {
						expect(update).toMatchObject({
							_tag: "Changes",
							fields: { sidebarVisible: false },
							tabs: [],
						})
						expect(JSON.stringify(update).length).toBeLessThan(150)
					}
					memory.commands.length = 0
					memory.emit({ _tag: "Message", id: view.id, channel: Channel.ready, payload: null })
					while (!messages().length) yield* Effect.sleep(10)
					expect(messages().map((message) => message.id)).toEqual([view.id])
					const refreshed = messages()[0]!.update
					expect(refreshed._tag).toBe("Snapshot")
					expect(applyBrowserUpdate(undefined, refreshed)?.state).toEqual(browser.state())
				}),
			{ pins: 1000 },
		))
	it("clears the previous profile's sync status over a JSON transport", () =>
		withBrowser((browser, memory) =>
			Effect.sync(() => {
				const target = memory.commands.find((cmd) => cmd.op === "ui")!
				const page = browser.window.views().find((view) => view.page.id === target.id)!.page
				const publisher = makeUiUpdates()
				const state = browser.state()
				const sync = { connected: true, busy: false, lastSync: 123, problem: null }
				memory.commands.length = 0
				publisher.send([page], { ...state, sync })
				publisher.send([page], { ...state, sync: undefined })
				const sent = memory.commands.flatMap((cmd) =>
					cmd.op === "message" && cmd.channel === Channel.state
						? [decode(JSON.parse(JSON.stringify(cmd.payload)))]
						: [],
				)
				expect(sent).toHaveLength(2)
				const initial = applyBrowserUpdate(undefined, sent[0]!)
				expect(initial?.state.sync).toEqual(sync)
				const updated = applyBrowserUpdate(initial, sent[1]!)
				expect(updated?.revision).toBe(2)
				expect(updated?.state.sync).toBeUndefined()
			}),
		))
	it("replays batches of tab edits and rejects gaps or unknown ordered ids", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const ui = memory.commands.find((cmd) => cmd.op === "ui")!

				const updates = () =>
					memory.commands.flatMap((cmd) =>
						cmd.op === "message" && cmd.id === ui.id && cmd.channel === Channel.state
							? [decode(cmd.payload)]
							: [],
					)
				while (!updates().length) yield* Effect.sleep(5)
				let current = updates().reduce<BrowserSnapshot | undefined>(applyBrowserUpdate, undefined)
				memory.commands.length = 0
				const added = browser.openTab("https://new.example/", true, "Today")
				const ready = () => {
					const row = updates()
						.reduce(applyBrowserUpdate, current)
						?.state.tabs.find((tab) => tab.id === added)
					return row?.title === "new.example" && !row.loading && !row.waking
				}
				while (!ready()) yield* Effect.sleep(5)
				const batch = updates()
				expect(batch.length).toBeGreaterThan(0)
				expect(applyBrowserUpdate(undefined, batch[0]!)).toBeUndefined()
				current = batch.reduce(applyBrowserUpdate, current)
				expect(current?.state).toEqual(browser.state())
				const before = current!
				memory.commands.length = 0
				const page = browser.contentsOf(added)!
				memory.emit({ _tag: "Title", id: page.id, title: "updated" })
				while (!updates().length) yield* Effect.sleep(5)
				const edit = updates()[0]!
				expect(edit).toMatchObject({ _tag: "Changes", tabs: [{ id: added, title: "updated" }] })
				expect(applyBrowserUpdate(before, { ...edit, revision: before.revision + 2 })).toBeUndefined()
				current = updates().reduce(applyBrowserUpdate, current)
				expect(current?.state).toEqual(browser.state())
				expect(
					applyBrowserUpdate(current, {
						_tag: "Changes",
						revision: current!.revision + 1,
						fields: {},
						tabs: [],
						order: [TabId.make("missing")],
					}),
				).toBeUndefined()
				memory.commands.length = 0
				browser.close(added)
				while (!updates().length) yield* Effect.sleep(5)
				expect(updates().reduce(applyBrowserUpdate, current)?.state).toEqual(browser.state())
			}),
		))
	it("filters agent updates, drops closed tabs and unsubscribes stop listeners", () =>
		withBrowser((browser) =>
			Effect.sync(() => {
				const id = browser.openTab("https://agent.example/", true, "Today")
				browser.setAgent({ clients: 1, driving: [id, id, TabId.make("missing")] })
				expect(browser.state().agent).toMatchObject({ clients: 1, driving: [id] })
				let stops = 0
				const off = browser.onStopAgents(() => {
					stops++
				})
				browser.run({ _tag: "StopAgents" })
				off()
				browser.run({ _tag: "StopAgents" })
				expect(stops).toBe(1)
				browser.close(id)
				expect(browser.state().agent.driving).toEqual([])
				browser.setAgent({ clients: 0, driving: [] })
				expect(browser.state().agent).toMatchObject({ clients: 0, driving: [] })
			}),
		))

	it("asks about downloads opened by a driven page until the agent disconnects", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const { id, page } = yield* loadedTab(browser, "https://agent.example/")
				browser.setAgent({ clients: 1, driving: [id] })
				memory.emit({
					_tag: "Open",
					id: page.id,
					url: "https://agent.example/child",
					disposition: "ForegroundTab",
				})
				const child = browser.contentsOf(browser.activeTabId()!)!
				expect(child.id).not.toBe(page.id)
				const asked: number[] = []
				browser.onDownload((source) => {
					asked.push(Number(source.id))
					return Effect.succeed(false)
				})
				const download = (name: string) =>
					memory.downloads.start({
						profile: browser.session().profile,
						page: Number(child.id),
						url: "https://agent.example/" + name,
					})
				download("first.txt")
				expect(asked).toEqual([Number(child.id)])
				browser.setAgent({ clients: 0, driving: [] })
				download("second.txt")
				expect(asked).toEqual([Number(child.id)])
			}),
		))

	it("resends the snapshot and palette data when the overlay reloads", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const view = memory.commands.find((cmd) => cmd.op === "ui" && cmd.query.view === "overlay")!
				const received = () =>
					memory.commands.flatMap((cmd) =>
						cmd.op === "message" && cmd.id === view.id ? [cmd.channel] : [],
					)
				browser.run({ _tag: "OpenPalette", mode: "NewTab" })
				yield* until(() => received().includes(Channel.paletteMemory))
				memory.commands.length = 0
				memory.emit({ _tag: "Message", id: view.id, channel: Channel.ready, payload: null })
				yield* until(() => received().includes(Channel.state))
				expect(received()).toEqual(expect.arrayContaining([Channel.history, Channel.paletteMemory]))
			}),
		))

	it("keeps driven pages behind split panes and ignores late snapshot completion after reselection", () =>
		withBrowser((browser) =>
			Effect.gen(function* () {
				const a = browser.openTab("https://a.example/", true, "Today")
				const b = browser.openTab("https://b.example/", false, "Today")
				const c = browser.openTab("https://c.example/", false, "Today")
				const ids = [a, b, c].map((id) => browser.contentsOf(id)!.id)
				const visible = () =>
					browser.window
						.views()
						.map((view) => view.page.id)
						.filter((id) => ids.includes(id))
				browser.setAgent({ clients: 1, driving: [c] })
				browser.run(ShellCommand.cases.SplitWithTab.make({ id: b, side: "Right" }))
				yield* Effect.sleep(20)
				expect(visible()).toEqual([ids[2], ids[0], ids[1]])
				browser.select(c)
				browser.select(a)
				browser.setAgent({ clients: 0, driving: [] })
				yield* Effect.sleep(20)
				expect(visible()).toEqual([ids[0], ids[1]])
				browser.close(a)
				expect(browser.activeTabId()).toBe(b)
				expect(visible()).toEqual([ids[1]])
			}),
		))
	it("keeps the rest of a group visible when its first tab closes", () =>
		withBrowser((browser) =>
			Effect.sync(() => {
				const first = browser.openTab("https://a.example/", true, "Today")
				const second = browser.openTab("https://b.example/", false, "Today")
				const id = browser.createGroup("Reading", "Blue", [first, second])
				browser.close(first)
				expect(browser.state().groups).toMatchObject([{ id, tabs: [second] }])
				browser.close(second)
				expect(browser.state().groups).toEqual([])
				expect(browser.hasAgentGroup(id)).toBe(false)
			}),
		))
	it("recognizes an empty agent group before its first tab joins and hides private groups", () =>
		withBrowser((browser) =>
			Effect.gen(function* () {
				const emptyId = browser.createGroup("Research", "Purple", [])
				expect(browser.agentState().groups).toEqual([])
				expect(browser.hasAgentGroup(emptyId)).toBe(true)

				const tab = browser.openTab("https://a.example/", false, "Today")
				browser.addToGroup(emptyId, [tab])
				expect(browser.agentState().groups).toMatchObject([{ id: emptyId, tabs: [tab] }])

				browser.closeGroup(emptyId)
				expect(browser.hasAgentGroup(emptyId)).toBe(false)

				// Groups belonging to the Private profile stay hidden from agents.
				const before = browser.state().activeProfileId
				browser.runUserAction("NewPrivateProfile", "Ui")
				while (browser.state().activeProfileId === before) yield* Effect.sleep(1)
				const privTab = browser.openTab("https://private.example/", true, "Today")
				const privGroup = browser.createGroup("Secret", "Gray", [privTab])
				expect(browser.hasAgentGroup(privGroup)).toBe(false)
			}),
		))
	it("restores the interleaved grid and its local page with fresh tab IDs", () => {
		const url = "https://same.example/"
		return withBrowser(
			(browser) =>
				Effect.gen(function* () {
					const first = browser.state().activeProfileId
					// Equal URLs are distinct Favorites. Closing the initial Today tab shifts IDs on restart.
					const initial = browser.state().activeTabId!
					const left = browser.openTab(url, true, "Favorite")
					const right = browser.openTab(url, true, "Favorite")
					browser.close(initial)
					browser.runUserAction("NewProfile", "Ui")
					while (browser.state().activeProfileId === first) yield* Effect.sleep(1)
					const middle = browser.openTab("https://middle.example/", true, "Favorite")
					browser.run(ShellCommand.cases.SetShareFavorites.make({ enabled: true }))
					browser.run(ShellCommand.cases.MoveSharedFavorite.make({ id: middle, index: 2 }))
					browser.run(ShellCommand.cases.OpenSharedFavorite.make({ id: right }))
					expect(browser.state().sharedFavoriteOrder).toEqual([left, middle, right])
				}),
			{
				afterRestart: (browser) =>
					Effect.sync(() => {
						const state = browser.state()
						const originals = state.profiles.find(
							(owner) => owner.id !== state.activeProfileId,
						)!.tabs
						const [left, right] = originals
						const middle = state.tabs.find((tab) => tab.url === "https://middle.example/")!
						const local = state.tabs.find((tab) => tab.sharedFrom)!
						expect(state.sharedFavoriteOrder).toEqual([left!.id, middle.id, right!.id])
						expect(left!.favoriteKey).not.toBe(right!.favoriteKey)
						expect(local.sharedFrom).toBe(right!.favoriteKey)
						browser.run(ShellCommand.cases.OpenSharedFavorite.make({ id: right!.id }))
						expect(browser.state().activeTabId).toBe(local.id)
						expect(browser.state().tabs).toHaveLength(2)
					}),
			},
		)
	})

	it("only sends Favorites from distant profiles while sharing is on", () =>
		withBrowser((browser) =>
			Effect.gen(function* () {
				const first = browser.state().activeProfileId
				const favorite = browser.openTab("https://work.example/", true, "Favorite")
				browser.openTab("https://pinned.example/", true, "Pinned")
				for (let i = 0; i < 2; i++) {
					const previous = browser.state().activeProfileId
					browser.runUserAction("NewProfile", "Ui")
					while (browser.state().activeProfileId === previous) yield* Effect.sleep(1)
				}
				const distant = () => browser.state().profiles.find((owner) => owner.id === first)?.tabs
				expect(distant()).toEqual([])
				browser.run(ShellCommand.cases.SetShareFavorites.make({ enabled: true }))
				expect(distant()).toMatchObject([{ id: favorite, zone: "Favorite" }])
				browser.run(ShellCommand.cases.SetShareFavorites.make({ enabled: false }))
				expect(distant()).toEqual([])
			}),
		))
	describe("with a Favorite shared from another profile", () => {
		const urlOf = (name: string) => `https://${name}.example/`
		/** A profile of its own on screen, sharing on, and `remote` the other profile's Favorite. */
		const withShared = (
			check: (
				browser: Browser["Service"],
				shared: {
					readonly remote: TabId
					readonly share: (enabled: boolean) => void
					readonly open: () => void
					readonly active: () => Tab | undefined
					readonly own: () => ReadonlyArray<TabId>
				},
			) => Effect.Effect<void>,
			desktop?: NonNullable<Parameters<typeof withBrowser>[1]>["desktop"],
		) =>
			withBrowser(
				(browser) =>
					Effect.gen(function* () {
						const first = browser.state().activeProfileId
						const remote = browser.openTab(urlOf("remote"), true, "Favorite")
						browser.runUserAction("NewProfile", "Ui")
						while (browser.state().activeProfileId === first) yield* Effect.sleep(1)
						const share = (enabled: boolean) =>
							browser.run(ShellCommand.cases.SetShareFavorites.make({ enabled }))
						share(true)
						yield* check(browser, {
							remote,
							share,
							open: () =>
								browser.run(ShellCommand.cases.OpenSharedFavorite.make({ id: remote })),
							active: () =>
								browser.state().tabs.find((tab) => tab.id === browser.state().activeTabId),
							own: () =>
								browser
									.state()
									.tabs.filter((tab) => tab.zone === "Favorite" && !tab.sharedFrom)
									.map((tab) => tab.id),
						})
					}),
				{ desktop },
			)

		it("keeps the order the grid showed once sharing is off", () =>
			withShared((browser, { remote, share, open, own }) =>
				Effect.sync(() => {
					const a = browser.openTab(urlOf("a"), true, "Favorite")
					open()
					const b = browser.openTab(urlOf("b"), true, "Favorite")
					expect(browser.state().sharedFavoriteOrder).toEqual([remote, a, b])
					browser.run(ShellCommand.cases.MoveSharedFavorite.make({ id: a, index: 3 }))
					expect(browser.state().sharedFavoriteOrder).toEqual([remote, b, a])
					share(false)
					expect(own()).toEqual([b, a])
				}),
			))

		it("shows a Favorite moved while sharing was off, or by an agent, where it was put", () =>
			withShared((browser, { remote, share }) =>
				Effect.sync(() => {
					const a = browser.openTab(urlOf("a"), true, "Favorite")
					const b = browser.openTab(urlOf("b"), true, "Favorite")
					browser.run(ShellCommand.cases.MoveSharedFavorite.make({ id: remote, index: 2 }))
					expect(browser.state().sharedFavoriteOrder).toEqual([a, remote, b])
					share(false)
					browser.run(ShellCommand.cases.MoveTab.make({ id: a, zone: "Favorite", index: 1 }))
					share(true)
					expect(browser.state().sharedFavoriteOrder).toEqual([b, remote, a])
					browser.move(a, "Favorite", 0)
					expect(browser.state().sharedFavoriteOrder).toEqual([a, remote, b])
				}),
			))

		it("puts a Favorite removed and added again back in its place", () =>
			withShared((browser, { remote }) =>
				Effect.sync(() => {
					const a = browser.openTab(urlOf("a"), true, "Favorite")
					browser.run(ShellCommand.cases.MoveSharedFavorite.make({ id: a, index: 0 }))
					expect(browser.state().sharedFavoriteOrder).toEqual([a, remote])
					browser.runUserAction("ToggleFavorite", "Ui")
					expect(browser.state().sharedFavoriteOrder).toEqual([remote])
					browser.runUserAction("ToggleFavorite", "Ui")
					expect(browser.state().sharedFavoriteOrder).toEqual([a, remote])
				}),
			))

		it("reopens a page that closed itself as a Today tab, not a second Favorite", () =>
			withShared((browser, { remote, open, active, own }) =>
				Effect.gen(function* () {
					browser.openTab(urlOf("today"), true, "Today")
					open()
					const local = active()!.id
					browser.contentsOf(local)!.close()
					while (browser.state().tabs.some((tab) => tab.id === local)) yield* Effect.sleep(1)
					browser.runUserAction("ReopenClosedTab", "Ui")
					expect(active()).toMatchObject({ url: urlOf("remote"), zone: "Today" })
					expect(browser.state().sharedFavoriteOrder).toEqual([remote])
					expect(own()).toEqual([])
				}),
			))

		it("keeps its tile when its page is closed, and shows the page again", () =>
			withShared((browser, { remote, open, active }) =>
				Effect.gen(function* () {
					browser.openTab(urlOf("today"), true, "Today")
					open()
					const local = active()!.id
					browser.run(ShellCommand.cases.CloseTab.make({ id: local }))
					while (browser.state().activeTabId === local) yield* Effect.sleep(1)
					expect(browser.state().sharedFavoriteOrder).toEqual([remote])
					open()
					expect(active()).toMatchObject({ id: local, url: urlOf("remote") })
				}),
			))

		it("reorders it and ends its pages without asking to move them, whichever profile is on screen", () => {
			const asked: Array<string> = []
			return withShared(
				(browser, { remote, share, open, own }) =>
					Effect.gen(function* () {
						const second = browser.state().activeProfileId
						const first = browser.state().profiles.find((each) => each.id !== second)!.id
						const a = browser.openTab(urlOf("a"), true, "Favorite")
						browser.run(ShellCommand.cases.MoveSharedFavorite.make({ id: remote, index: 2 }))
						expect(browser.state().sharedFavoriteOrder).toEqual([a, remote])
						open()
						// Ended from the other profile, while the page belongs to this one.
						browser.run(ShellCommand.cases.SelectProfile.make({ id: first }))
						share(false)
						browser.run(ShellCommand.cases.SelectProfile.make({ id: second }))
						while (browser.state().tabs.some((tab) => tab.url === urlOf("remote")))
							yield* Effect.sleep(1)
						expect(own()).toEqual([a])
						expect(asked).toEqual([])
					}),
				{ ask: (_, { message }) => Effect.sync(() => (asked.push(message), 1)) },
			)
		})

		it("takes a press on it back when the press turns into a drag", () =>
			withShared((browser, { remote, open, active }) =>
				Effect.sync(() => {
					const borrowed = browser.openTab(urlOf("remote"), true, "Today")
					const today = browser.openTab(urlOf("today"), true, "Today")
					open()
					expect(active()).toMatchObject({ id: borrowed, zone: "Favorite" })
					browser.run(ShellCommand.cases.BeganTabDrag.make({ id: remote }))
					expect(active()!.id).toBe(today)
					expect(browser.state().tabs.find((tab) => tab.id === borrowed)?.zone).toBe("Today")
					browser.run(ShellCommand.cases.RemoveTab.make({ id: borrowed }))
					open()
					browser.run(ShellCommand.cases.BeganTabDrag.make({ id: remote }))
					expect(browser.state().tabs.map((tab) => tab.id)).toEqual([today])
				}),
			))

		it("drops several picked tabs into the grid together", () =>
			withShared((browser, { remote }) =>
				Effect.sync(() => {
					const a = browser.openTab(urlOf("a"), true, "Favorite")
					const b = browser.openTab(urlOf("b"), true, "Today")
					const c = browser.openTab(urlOf("c"), true, "Today")
					browser.run(
						ShellCommand.cases.MoveSharedFavorite.make({ id: c, index: 1, picks: [c, b] }),
					)
					expect(browser.state().sharedFavoriteOrder).toEqual([remote, c, b, a])
				}),
			))

		it("asks before a tab dragged from another profile becomes a Favorite here", () => {
			const asked: Array<string> = []
			return withShared(
				(browser, { remote }) =>
					Effect.gen(function* () {
						const a = browser.openTab(urlOf("a"), true, "Favorite")
						const second = browser.state().activeProfileId
						const first = browser.state().profiles.find((each) => each.id !== second)!.id
						browser.run(ShellCommand.cases.SelectProfile.make({ id: first }))
						const carried = browser.openTab(urlOf("carried"), true, "Today")
						browser.run(ShellCommand.cases.SelectProfile.make({ id: second }))
						browser.run(ShellCommand.cases.MoveSharedFavorite.make({ id: carried, index: 1 }))
						while (browser.state().sharedFavoriteOrder?.length !== 3) yield* Effect.sleep(1)
						const moved = browser.state().tabs.find((tab) => tab.url === urlOf("carried"))!
						expect(asked).toHaveLength(1)
						expect(browser.state().sharedFavoriteOrder).toEqual([remote, moved.id, a])
					}),
				{ ask: (_, { message }) => Effect.sync(() => (asked.push(message), 0)) },
			)
		})

		it("leaves removing and pinning it out of ToggleFavorite and TogglePin", () =>
			withShared((browser, { remote, open, active }) =>
				Effect.sync(() => {
					open()
					browser.runUserAction("ToggleFavorite", "Ui")
					browser.runUserAction("TogglePin", "Ui")
					expect(active()).toMatchObject({ zone: "Favorite", url: urlOf("remote") })
					expect(browser.state().sharedFavoriteOrder).toEqual([remote])
				}),
			))

		it("appends new Favorites across profiles at the end in the order they were added", () =>
			withShared((browser, { remote }) =>
				Effect.sync(() => {
					const second = browser.state().activeProfileId
					const first = browser.state().profiles.find((each) => each.id !== second)!.id
					const addedInSecond = browser.openTab(urlOf("second-new"), true, "Favorite")
					browser.run(ShellCommand.cases.SelectProfile.make({ id: first }))
					const addedInFirst = browser.openTab(urlOf("first-new"), true, "Favorite")
					expect(browser.state().sharedFavoriteOrder).toEqual([remote, addedInSecond, addedInFirst])
				}),
			))

		it("shows a context menu on another profile's Favorite for switching, renaming, closing and removing", () =>
			withShared((browser, { remote, open, active }) =>
				Effect.gen(function* () {
					const second = browser.state().activeProfileId
					const first = browser.state().profiles.find((each) => each.id !== second)!
					const menuOf = () => {
						browser.run(ShellCommand.cases.ShowTabMenu.make({ id: remote, x: 20, y: 20 }))
						const menu = browser.state().menu
						if (menu === null) throw new Error("Expected Tab menu")
						return menu
					}
					const choose = (label: string) => {
						const menu = menuOf()
						const item = menu.items.find((each) => each._tag === "Action" && each.label === label)
						if (item?._tag !== "Action") throw new Error(`Missing menu item ${label}`)
						browser.run(ShellCommand.cases.ChooseMenuItem.make({ menu: menu.id, item: item.id }))
					}
					const beforeOpen = menuOf()
					expect(
						beforeOpen.items.map((each) => (each._tag === "Separator" ? "---" : each.label)),
					).toEqual([
						`Shared from ${first.name}`,
						`Open in ${first.name}`,
						`Remove from ${first.name}’s Favorites`,
						"Rename Tab…",
						"---",
						"Copy Link",
						"Duplicate",
					])
					// Open in owning profile switches profiles and selects the original Favorite.
					choose(`Open in ${first.name}`)
					expect(browser.state().activeProfileId).toBe(first.id)
					expect(browser.state().activeTabId).toBe(remote)
					// Back in the second profile, open the shared Favorite and rename it inline.
					browser.run(ShellCommand.cases.SelectProfile.make({ id: second }))
					browser.openTab(urlOf("today"), true, "Today")
					open()
					const local = active()!.id
					choose("Rename Tab…")
					expect(browser.state().renamingTab).toBe(remote)
					browser.run(ShellCommand.cases.RenameTab.make({ id: remote, name: "Shared Home" }))
					expect(
						browser
							.state()
							.profiles.find((each) => each.id === first.id)
							?.tabs.find((tab) => tab.id === remote)?.name,
					).toBe("Shared Home")
					// While the local copy is awake, Close Tab appears and puts it to sleep: the screen moves on at
					// once, and the copy rests once its page has had its say.
					choose("Close Tab")
					while (browser.state().activeTabId === local) yield* Effect.sleep(1)
					while (browser.state().tabs.find((tab) => tab.id === local)?.asleep !== true)
						yield* Effect.sleep(1)
					// Removing from the owner's Favorites moves the original to Today and releases the local page to Today.
					choose(`Remove from ${first.name}’s Favorites`)
					expect(browser.state().sharedFavoriteOrder).toEqual([])
					expect(browser.state().tabs.find((tab) => tab.id === local)?.zone).toBe("Today")
					expect(
						browser
							.state()
							.profiles.find((each) => each.id === first.id)
							?.tabs.find((tab) => tab.id === remote)?.zone,
					).toBe("Today")
				}),
			))

		it("counts it in the number keys and in next and previous tab", () =>
			withShared((browser, { active }) =>
				Effect.sync(() => {
					const a = browser.openTab(urlOf("a"), true, "Favorite")
					const today = browser.openTab(urlOf("today"), true, "Today")
					browser.selectTabAt(1)
					expect(active()!.id).toBe(a)
					browser.selectTabAt(0)
					expect(active()).toMatchObject({ url: urlOf("remote"), zone: "Favorite" })
					browser.runUserAction("NextTab", "Ui")
					expect(active()!.id).toBe(a)
					browser.runUserAction("NextTab", "Ui")
					expect(active()!.id).toBe(today)
					browser.runUserAction("NextTab", "Ui")
					expect(active()!.url).toBe(urlOf("remote"))
					browser.runUserAction("PreviousTab", "Ui")
					expect(active()!.id).toBe(today)
				}),
			))
	})

	it("keeps failed extension installs with the initiating profile", () =>
		withBrowser((browser) =>
			Effect.gen(function* () {
				const first = browser.state().activeProfileId
				browser.runUserAction("NewProfile", "Ui")
				while (browser.state().activeProfileId === first) yield* Effect.sleep(1)
				const second = browser.state().activeProfileId
				const id = "test-extension"
				// The portable engine always fails installation, without contacting the store.
				browser.run(ShellCommand.cases.InstallExtension.make({ id }))
				expect(browser.state().extensionInstall).toMatchObject({ _tag: "Failed", id })
				browser.run(ShellCommand.cases.SelectProfile.make({ id: first }))
				expect(browser.state().extensionInstall).toBeNull()
				browser.run(ShellCommand.cases.InstallExtension.make({ id: "another-extension" }))
				expect(browser.state().extensionInstall).toMatchObject({
					_tag: "Failed",
					id: "another-extension",
				})
				browser.run(ShellCommand.cases.SelectProfile.make({ id: second }))
				expect(browser.state().extensionInstall).toMatchObject({ _tag: "Failed", id })
			}),
		))
	it("queues work until ready, handles crashes, and never resurrects a closed page", () =>
		withBrowser((browser, memory, engine) =>
			Effect.gen(function* () {
				expect(browser.state().unsupported).toContain("Extensions")
				expect(engine.automation).toBeUndefined()
				memory.delayViews()
				const url = "https://first.example/"
				const id = browser.openTab(url, true, "Today")
				const page = browser.contentsOf(id)!
				expect(memory.commands.some((cmd) => cmd.id === page.id && cmd.op === "navigate")).toBe(false)
				memory.emit({ _tag: "Ready", id: page.id })
				yield* Effect.yieldNow
				expect(page.url()).toBe(url)
				memory.emit({ _tag: "Crash", id: page.id })
				yield* Effect.yieldNow
				expect(browser.state().tabs.find((t) => t.id === id)?.problem?._tag).toBe("Crashed")
				memory.emit({ _tag: "Commit", id: page.id, url, entry: "Replace" })
				yield* Effect.yieldNow
				expect(browser.state().tabs.find((t) => t.id === id)?.problem).toBeNull()
				const late = browser.openTab("https://late.example/", true, "Today")
				const pending = browser.contentsOf(late)!
				browser.close(late)
				memory.emit({ _tag: "Ready", id: pending.id })
				expect(memory.commands.some((cmd) => cmd.id === pending.id && cmd.op === "navigate")).toBe(
					false,
				)
				expect(yield* Stream.runCollect(pending.events)).toEqual([PageEvent.Destroyed()])
			}),
		))
	it("fails queued queries when creation fails and drops a late acknowledgement", () =>
		withBrowser((browser, memory, engine) =>
			Effect.gen(function* () {
				memory.delayViews()
				const view = engine.createPageView(browser.session())
				const id = view.page.id
				view.page.load("https://pending.example/")
				const script = yield* Effect.forkChild(Effect.flip(view.page.run("1")).pipe(Effect.orDie))
				yield* Effect.yieldNow
				memory.emit({ _tag: "Failed", id, message: "Native view unavailable" })
				expect((yield* Effect.flip(view.ready).pipe(Effect.orDie))._tag).toBe("ViewFailed")
				expect((yield* Fiber.join(script))._tag).toBe("ScriptFailed")
				expect((yield* Effect.flip(view.page.capture).pipe(Effect.orDie))._tag).toBe("CaptureFailed")
				memory.emit({ _tag: "Ready", id })
				expect(
					memory.commands.some((command) => command.id === id && command.op === "navigate"),
				).toBe(false)
				expect(view.page.isLoading()).toBe(false)
				view.page.close()
			}),
		))
	it("keeps a visit for each push and traversal, editing only the replaced visit", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const url = "https://example.test/"
				const tab = browser.openTab(url, true, "Today")
				const { id } = browser.contentsOf(tab)!
				yield* Effect.yieldNow
				const first = url + "first"
				const revised = url + "revised"
				memory.emit({ _tag: "InPage", id, url: first, entry: "Push" })
				memory.emit({ _tag: "InPage", id, url: first, entry: "Push" })
				memory.emit({ _tag: "InPage", id, url: revised, entry: "Replace" })
				memory.emit({ _tag: "InPage", id, url: first, entry: "Move", by: -1 })
				// The page updates its title synchronously. Yield to its queued event consumer
				// before inspecting the independent shell journal.
				memory.emit({ _tag: "Title", id, title: "Back at first" })
				yield* Effect.yieldNow
				browser.runUserAction("ShowHistory", "Ui")
				browser.run({
					_tag: "QueryVisits",
					profile: browser.state().activeProfileId,
					request: 1,
					filter: { text: "", from: null, until: null, includeHidden: true, offset: 0 },
				})
				while (
					!memory.commands.some((cmd) => cmd.op === "message" && cmd.channel === Channel.visitPage)
				)
					yield* Effect.sleep(1)
				const visits = memory.commands.flatMap((cmd) =>
					cmd.op === "message" && cmd.channel === Channel.visitPage
						? Schema.decodeUnknownSync(VisitPage)(cmd.payload).rows
						: [],
				)
				expect(visits.map((visit) => visit.url)).toEqual([first, revised, first, url])
			}),
		))
	it("isolates untrusted messages and restores history in a fresh view", () =>
		withBrowser((browser, memory, engine) =>
			Effect.gen(function* () {
				const id = browser.openTab("https://first.example/", true, "Today")
				const page = browser.contentsOf(id)!
				yield* Effect.yieldNow
				memory.emit({
					_tag: "Message",
					id: page.id,
					channel: Channel.command,
					payload: { _tag: "RemoveTab", id },
				})
				yield* page.loadAndWait("https://second.example/")
				expect(browser.contentsOf(id)).toBe(page)
				const saved = page.history()
				browser.close(id)
				const replacement = engine.createPageView(browser.session())
				replacement.page.restore(saved)
				yield* Effect.yieldNow
				expect(replacement.page.url()).toBe("https://second.example/")
				replacement.page.goBack()
				yield* Effect.yieldNow
				expect(replacement.page.url()).toBe("https://first.example/")
				expect(replacement.page.canGoForward()).toBe(true)
			}),
		))
	it("releases the private session and its pages on every retirement", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const original = browser.session()
				for (let n = 0; n < 3; n++) {
					browser.runUserAction("NewPrivateProfile", "Ui")
					while (!browser.privateOnScreen()) yield* Effect.sleep(1)
					const session = browser.session()
					expect(session.profile).not.toBe(original.profile)
					const id = browser.openTab("https://private.example/", true, "Today")
					expect(browser.contentsOf(id)).toBeUndefined()
					const page = memory.commands.find(
						(cmd) => cmd.op === "create" && cmd.profile === session.profile,
					)!
					browser.runUserAction("ClosePrivateProfile", "Ui")
					while (
						!memory.commands.some((cmd) => cmd.op === "retire" && cmd.profile === session.profile)
					)
						yield* Effect.sleep(1)
					expect(memory.live.has(page.id)).toBe(false)
					expect(browser.session()).toBe(original)
				}
			}),
		))
})

it("closes a page that does not answer its beforeunload only once its unload deadline expires", () => {
	const runtime = memoryBrowser().pipe(
		Layer.updateService(Engine, (engine) => ({
			...engine,
			createPageView: (session) => {
				const view = engine.createPageView(session)
				return {
					...view,
					page: {
						...view.page,
						// A stuck page never says whether it may go.
						close: (how) => {
							if (how !== "Ask") view.page.close(how)
						},
					},
				}
			},
		})),
		Layer.provideMerge(TestClock.layer()),
	)
	return withBrowser(
		(browser) =>
			Effect.gen(function* () {
				const id = browser.openTab("https://stuck.example/", true, "Today")
				const page = browser.contentsOf(id)!
				browser.run(ShellCommand.cases.CloseTab.make({ id }))
				// The tab leaves sight at once, as Chrome's does; its page has until the deadline.
				expect(browser.activeTabId()).not.toBe(id)
				expect(browser.state().tabs.some((tab) => tab.id === id)).toBe(false)
				yield* TestClock.adjust(2_999)
				expect(page.isDestroyed()).toBe(false)
				yield* TestClock.adjust(1)
				expect(page.isDestroyed()).toBe(true)
				expect(browser.state().tabs.some((tab) => tab.id === id)).toBe(false)
			}),
		{ runtime },
	)
})

// promise: crash-closed-tab-twice
it("closes a tab whose page closed itself, and takes a close that arrives after as nothing", () =>
	withBrowser((browser) =>
		Effect.gen(function* () {
			const first = yield* loadedTab(browser, "https://a.example/")
			const second = yield* loadedTab(browser, "https://b.example/")
			// The page's own `window.close()`, then Bark's close of the same tab, as the extensions ask.
			second.page.close()
			yield* until(() => !browser.state().tabs.some((tab) => tab.id === second.id))
			const before = browser.state().tabs
			browser.run(ShellCommand.cases.CloseTab.make({ id: second.id }))
			// And an agent's close, which goes straight to the tab's close.
			browser.close(second.id)
			yield* Effect.yieldNow
			expect(browser.state().tabs).toEqual(before)
			expect(browser.activeTabId()).toBe(first.id)
		}),
	))

describe("What a portable host cannot do", () => {
	it("is in its state with what its host adds, so none of it is offered or run", () =>
		withBrowser((browser) =>
			Effect.gen(function* () {
				browser.openTab("https://a.example/", true, "Today")
				yield* Effect.yieldNow
				const state = browser.state()
				expect(state.unsupported).toEqual(
					expect.arrayContaining([
						"DevTools",
						"UiDevTools",
						"ViewSource",
						"SitePermissions",
						"PictureInPicture",
						"WebNotifications",
						"AppIcon",
						"AgentControl",
					]),
				)
				for (const id of [
					"OpenDevTools",
					"OpenUiDevTools",
					"ViewSource",
					"PictureInPicture",
					"ToggleAgentControl",
					"InstallCommandLineTool",
					"ChangeAppIcon",
					"AddExtension",
				] as const)
					expect(actionAvailable(id, state), id).toBe(false)
				expect(actionAvailable("Reload", state)).toBe(true)
				// Updates were not named by this host, and the portable desktop has no say about them.
				expect(actionAvailable("CheckForUpdates", state)).toBe(true)
				browser.runUserAction("ToggleAgentControl", "Ui")
				expect(browser.state().agent.enabled).toBe(state.agent.enabled)
			}),
		))

	it("draws the menus the system would pop up, over what is open", () =>
		withBrowser(
			(browser) =>
				Effect.sync(() => {
					const id = browser.state().activeProfileId
					browser.run(ShellCommand.cases.ShowProfileMenu.make({ id, x: 40, y: 50 }))
					const { menu, overlay } = browser.state()
					expect(overlay).toMatchObject({ _tag: "Menu" })
					expect(menu).toMatchObject({ label: "Profile", x: 40, y: 50 })
					expect(
						menu?.items.flatMap((each) => (each._tag === "Action" ? [each.label] : [])),
					).toEqual(["Edit Name and Icon…", "Edit Theme…", "Delete Profile…"])
					if (menu) browser.run(ShellCommand.cases.DismissMenu.make({ menu: menu.id }))
					expect(browser.state().menu).toBeNull()
					browser.runUserAction("ShowSettings", "Ui")
					browser.run(ShellCommand.cases.ShowProfileMenu.make({ id, x: 40, y: 50 }))
					expect(browser.state().overlay).toMatchObject({ _tag: "Settings" })
					const over = browser.state().menu
					expect(over?.label).toBe("Profile")
					if (over) browser.run(ShellCommand.cases.DismissMenu.make({ menu: over.id }))
					expect(browser.state().menu).toBeNull()
					expect(browser.state().overlay).toMatchObject({ _tag: "Settings" })
				}),
			{ desktop: { drawsMenus: true } },
		))

	it("hides the sidebar dragged under its least keeping its width, and tells how to get it back once", () =>
		withBrowser(
			(browser) =>
				Effect.sync(() => {
					const drag = (...steps: ReadonlyArray<ShellCommand>) => {
						browser.run(ShellCommand.cases.BeginSidebarResize.make({}))
						for (const step of steps) browser.run(step)
						browser.run(ShellCommand.cases.EndSidebarResize.make({}))
					}
					// Dragged under and back out in one drag, it shows again at the pointer, with no tip.
					drag(
						ShellCommand.cases.ResizeSidebar.make({ width: 240 }),
						ShellCommand.cases.HideSidebarByDrag.make({ width: 300 }),
						ShellCommand.cases.ResizeSidebar.make({ width: 250 }),
					)
					expect(browser.state()).toMatchObject({ sidebarVisible: true, sidebarWidth: 250 })
					expect(browser.state().toast).toBeNull()
					drag(ShellCommand.cases.HideSidebarByDrag.make({ width: 300 }))
					expect(browser.state()).toMatchObject({ sidebarVisible: false, sidebarWidth: 300 })
					expect(browser.state().toast?.kind).toBe("HidSidebar")
					browser.runUserAction("ToggleSidebar", "Ui")
					expect(browser.state()).toMatchObject({ sidebarVisible: true, sidebarWidth: 300 })
					browser.run(ShellCommand.cases.ShowNavigationMenu.make({ x: 120, y: 30 }))
					const menu = browser.state().menu
					expect(menu).toMatchObject({ label: "Navigation", x: 120, y: 30 })
					expect(
						menu?.items.flatMap((each) => (each._tag === "Action" ? [each.label] : [])),
					).toEqual(["Reload", "Hide Sidebar"])
					if (menu) browser.run(ShellCommand.cases.DismissMenu.make({ menu: menu.id }))
					const tip = browser.state().toast?.id
					drag(ShellCommand.cases.HideSidebarByDrag.make({ width: 250 }))
					expect(browser.state().sidebarVisible).toBe(false)
					// The tip is not shown a second time.
					expect(browser.state().toast?.id ?? null).toBe(tip ?? null)
				}),
			{ desktop: { drawsMenus: true } },
		))

	it("names Toggle Sidebar's own keys in the sidebar's tip, as the person bound them", () =>
		withBrowser((browser) =>
			Effect.sync(() => {
				const hide = () => {
					browser.run(ShellCommand.cases.BeginSidebarResize.make({}))
					browser.run(ShellCommand.cases.HideSidebarByDrag.make({ width: 300 }))
					browser.run(ShellCommand.cases.EndSidebarResize.make({}))
				}
				browser.run(ShellCommand.cases.SetShortcut.make({ id: "ToggleSidebar", keys: "⌃⌥⌘S" }))
				hide()
				expect(browser.state().toast).toMatchObject({ kind: "HidSidebar", keys: "⌃⌥⌘S" })
			}),
		))

	it("keeps the sidebar's tip for a drag that hides it with no overlay over the window", () =>
		withBrowser((browser) =>
			Effect.sync(() => {
				const hide = () => {
					browser.run(ShellCommand.cases.BeginSidebarResize.make({}))
					browser.run(ShellCommand.cases.HideSidebarByDrag.make({ width: 300 }))
					browser.run(ShellCommand.cases.EndSidebarResize.make({}))
				}
				browser.runUserAction("ShowSettings", "Ui")
				hide()
				expect(browser.state().toast).toBeNull()
				browser.run(ShellCommand.cases.CloseOverlay.make({}))
				browser.run(ShellCommand.cases.FinishedOverlayExit.make({}))
				browser.runUserAction("ToggleSidebar", "Ui")
				hide()
				expect(browser.state().toast?.kind).toBe("HidSidebar")
			}),
		))

	it("starts each drag of the sidebar's edge afresh, though the last one never said it ended", () =>
		withBrowser((browser) =>
			Effect.sync(() => {
				// A drag hides the sidebar, and its end is lost (the window lost the pointer).
				browser.run(ShellCommand.cases.BeginSidebarResize.make({}))
				browser.run(ShellCommand.cases.HideSidebarByDrag.make({ width: 300 }))
				browser.runUserAction("ToggleSidebar", "Ui")
				browser.runUserAction("ToggleSidebar", "Ui")
				expect(browser.state().sidebarVisible).toBe(false)
				// The next drag that reads a width does not show the sidebar hidden by ⌘S.
				browser.run(ShellCommand.cases.BeginSidebarResize.make({}))
				browser.run(ShellCommand.cases.ResizeSidebar.make({ width: 250 }))
				browser.run(ShellCommand.cases.EndSidebarResize.make({}))
				expect(browser.state().sidebarVisible).toBe(false)
			}),
		))

	it("takes back a press's choice of a tab when the press becomes a drag of it", () =>
		withBrowser((browser) =>
			Effect.sync(() => {
				const behind = browser.openTab("https://behind.example/", false, "Today")
				const shown = browser.openTab("https://shown.example/", true, "Today")
				const press = (id: typeof shown) =>
					browser.run(ShellCommand.cases.SelectTab.make({ id, pressed: true }))
				// Pressed and dragged to the page's edge: the page shown stays, and the edges offer Split View.
				press(behind)
				expect(browser.activeTabId()).toBe(behind)
				browser.run(ShellCommand.cases.BeganTabDrag.make({ id: behind }))
				expect(browser.activeTabId()).toBe(shown)
				expect(browser.state().overlay).toMatchObject({ _tag: "SplitDrop", tab: behind })
				browser.run(ShellCommand.cases.EndedTabDrag.make({}))
				// Pressed and dragged to another place in the list: it moves, and the page shown stays.
				press(behind)
				browser.run(ShellCommand.cases.BeganTabDrag.make({ id: behind }))
				browser.run(ShellCommand.cases.MoveTab.make({ id: behind, zone: "Today", index: 1 }))
				browser.run(ShellCommand.cases.EndedTabDrag.make({}))
				expect(browser.activeTabId()).toBe(shown)
				// Pressed and let go: it is chosen, and stays chosen however the next drag goes.
				press(behind)
				expect(browser.activeTabId()).toBe(behind)
				browser.run(ShellCommand.cases.BeganTabDrag.make({ id: shown }))
				browser.run(ShellCommand.cases.EndedTabDrag.make({}))
				expect(browser.activeTabId()).toBe(behind)
				// A choice made otherwise, by the keyboard or the palette, is never taken back.
				browser.run(ShellCommand.cases.SelectTab.make({ id: shown }))
				browser.run(ShellCommand.cases.BeganTabDrag.make({ id: shown }))
				expect(browser.activeTabId()).toBe(shown)
				// Pressed and let go, then left for another tab some other way (here a link opening in front):
				// a later drag of it, with ⌘ or ⇧ held, so with no press of its own, leaves the page where it is.
				press(behind)
				const front = browser.openTab("https://front.example/", true, "Today")
				expect(browser.activeTabId()).toBe(front)
				browser.run(ShellCommand.cases.BeganTabDrag.make({ id: behind }))
				expect(browser.activeTabId()).toBe(front)
				browser.run(ShellCommand.cases.EndedTabDrag.make({}))
				// Nor when it was left and gone back to by the keyboard (Next Tab, Previous Tab): that choice is
				// no press's.
				press(behind)
				browser.run(ShellCommand.cases.RunAction.make({ id: "NextTab" }))
				expect(browser.activeTabId()).not.toBe(behind)
				browser.run(ShellCommand.cases.RunAction.make({ id: "PreviousTab" }))
				expect(browser.activeTabId()).toBe(behind)
				browser.run(ShellCommand.cases.BeganTabDrag.make({ id: behind }))
				expect(browser.activeTabId()).toBe(behind)
			}),
		))

	it("gives a menu drawn over a peek the keyboard, and the page it back as the menu closes", () =>
		withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					const { page } = yield* loadedTab(browser, "https://a.example/")
					const [, overlayView] = memory.commands.flatMap((each) =>
						each.op === "createUi" ? [each.id] : [],
					)
					const focused = () => memory.commands.filter((each) => each.op === "focus").at(-1)?.id
					browser.run(ShellCommand.cases.OpenDownloads.make({ anchor: null, expanded: false }))
					expect(browser.state().overlay).toMatchObject({ _tag: "Downloads" })
					const before = focused()
					expect(before).not.toBe(overlayView)
					const id = browser.state().activeProfileId
					browser.run(ShellCommand.cases.ShowProfileMenu.make({ id, x: 40, y: 50 }))
					expect(browser.state().overlay).toMatchObject({ _tag: "Downloads" })
					expect(focused()).toBe(overlayView)
					const menu = browser.state().menu
					if (menu) browser.run(ShellCommand.cases.DismissMenu.make({ menu: menu.id }))
					expect([browser.state().menu, focused()]).toEqual([null, page.id])
					// An overlay that has the keyboard keeps it, and the menu gives nothing back.
					browser.runUserAction("ShowSettings", "Ui")
					expect(focused()).toBe(overlayView)
					const sent = memory.commands.length
					browser.run(ShellCommand.cases.ShowProfileMenu.make({ id, x: 40, y: 50 }))
					const over = browser.state().menu
					if (over) browser.run(ShellCommand.cases.DismissMenu.make({ menu: over.id }))
					expect(memory.commands.slice(sent).filter((each) => each.op === "focus")).toEqual([])
				}),
			{ desktop: { drawsMenus: true } },
		))

	it("keeps downloads in the folder its host names, and in the profile's own otherwise", async () => {
		const folder = (desktop?: { downloads: string }) => {
			let found = ""
			return withBrowser(
				(_browser, _memory, _engine, _root, host) =>
					Effect.sync(() => {
						found = host.path("downloads")
					}),
				{ desktop },
			).then(() => found)
		}
		expect(await folder({ downloads: "/Users/someone/Downloads" })).toBe("/Users/someone/Downloads")
		expect(await folder()).toMatch(/bark-contract-.*[\\/]Downloads$/)
	})

	it("leaves a system menu to a desktop that has one", () =>
		withBrowser((browser) =>
			Effect.sync(() => {
				const id = browser.state().activeProfileId
				browser.run(ShellCommand.cases.ShowProfileMenu.make({ id, x: 40, y: 50 }))
				expect(browser.state().menu).toBeNull()
				expect(browser.state().overlay).toBeNull()
			}),
		))

	it("offers no page source in the site's menu", () =>
		withBrowser((browser) =>
			Effect.gen(function* () {
				browser.openTab("https://a.example/", true, "Today")
				yield* Effect.yieldNow
				browser.run(ShellCommand.cases.ShowSiteMenu.make({ x: 10, y: 10 }))
				const labels = browser
					.state()
					.menu?.items.flatMap((each) => (each._tag === "Action" ? [each.label] : []))
				expect(labels).toContain("Reload Without Cache")
				expect(labels).not.toContain("View Page Source")
			}),
		))

	it("says whether the page has the text, without a count it was not given", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const id = browser.openTab("https://a.example/", true, "Today")
				const page = browser.contentsOf(id)!
				// The browser has heard of the navigation, which would close the bar, once it has the title after it.
				while (browser.state().tabs.find((tab) => tab.id === id)?.title !== "a.example")
					yield* Effect.sleep(1)
				browser.runUserAction("FindInPage", "Ui")
				browser.run(ShellCommand.cases.FindInPage.make({ text: "bark", forward: true }))
				const sent = memory.commands.findLast((each) => each.op === "find")
				expect(sent).toMatchObject({ id: page.id, text: "bark", backwards: false })
				if (sent?.op !== "find") return
				memory.emit({ _tag: "Found", id: page.id, request: sent.request, found: true })
				const answered = () => {
					const { overlay } = browser.state()
					return overlay?._tag !== "Find" || overlay.searched
				}
				while (!answered()) yield* Effect.sleep(1)
				expect(browser.state().overlay).toMatchObject({
					_tag: "Find",
					searched: true,
					matches: 1,
					active: 0,
					uncounted: true,
				})
			}),
		))

	it("shows a failed load as the problem the host's code names", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const id = browser.openTab("https://a.example/", true, "Today")
				const page = browser.contentsOf(id)!
				const tab = () => browser.state().tabs.find((each) => each.id === id)
				// A navigation heard after the failure would start the tab afresh: it has its title first.
				while (tab()?.title !== "a.example") yield* Effect.sleep(1)
				memory.emit({ _tag: "Failed", id: page.id, message: "No such host", code: -105 })
				while (tab()?.problem === null) yield* Effect.sleep(1)
				expect(tab()?.problem).toMatchObject({ _tag: "LoadFailed", code: -105 })
			}),
		))

	it("keeps a tab's Back, Forward, address and name right when its page moves by itself", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const id = browser.openTab("https://a.example/", true, "Today")
				const page = browser.contentsOf(id)!
				const tab = () => browser.state().tabs.find((each) => each.id === id)
				while (tab()?.title !== "a.example") yield* Effect.sleep(1)
				yield* page.loadAndWait("https://b.example/")
				yield* page.loadAndWait("https://c.example/")
				expect([tab()?.canGoBack, tab()?.canGoForward]).toEqual([true, false])
				// A swipe, or the page's own `history.back()`: the host says where its list now is.
				const moves = (url: string, by: number) => {
					memory.emit({ _tag: "Start", id: page.id })
					memory.emit({ _tag: "Commit", id: page.id, url, entry: "Move", by })
					memory.emit({ _tag: "Finish", id: page.id })
					memory.emit({ _tag: "Title", id: page.id, title: new URL(url).hostname })
				}
				moves("https://b.example/", -1)
				while (tab()?.title !== "b.example") yield* Effect.sleep(1)
				expect(tab()).toMatchObject({
					url: "https://b.example/",
					canGoBack: true,
					canGoForward: true,
				})
				moves("https://a.example/", -1)
				while (tab()?.title !== "a.example") yield* Effect.sleep(1)
				expect(tab()).toMatchObject({
					url: "https://a.example/",
					canGoBack: false,
					canGoForward: true,
				})
				// Forward from the shell goes to the entry the page left, not to a new one.
				browser.runUserAction("GoForward", "Ui")
				while (tab()?.url !== "https://b.example/") yield* Effect.sleep(1)
				expect(page.history().index).toBe(1)
				expect(page.history().entries.map((each) => each.url)).toEqual([
					"https://a.example/",
					"https://b.example/",
					"https://c.example/",
				])
				// A new entry of the document's own drops what was ahead.
				memory.emit({ _tag: "InPage", id: page.id, url: "https://b.example/#part", entry: "Push" })
				while (tab()?.url !== "https://b.example/#part") yield* Effect.sleep(1)
				expect([tab()?.canGoBack, tab()?.canGoForward]).toEqual([true, false])
				memory.emit({ _tag: "Favicon", id: page.id, icon: "" })
				while (tab()?.favicon !== null) yield* Effect.sleep(1)
			}),
		))

	it("reloads from the origin when the cache is to be passed over", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const id = browser.openTab("https://a.example/", true, "Today")
				const page = browser.contentsOf(id)!
				yield* Effect.yieldNow
				page.reload()
				expect(memory.commands.at(-1)).toEqual({ op: "reload", id: page.id })
				page.reloadIgnoringCache()
				expect(memory.commands.at(-1)).toEqual({ op: "reload", id: page.id, fromOrigin: true })
			}),
		))
})

describe("A portable view's page events", () => {
	it("carry the host's failure code, mark a load the page gave up, and count no matches", () =>
		Effect.gen(function* () {
			const { transport } = memoryEngine()
			const view = makeView(
				transport,
				1,
				"default",
				() => {},
				() => {},
			)
			const heard = yield* Effect.forkChild(Stream.runCollect(view.view.page.events))
			yield* Effect.yieldNow
			view.receive({ _tag: "Ready", id: 1 })
			view.receive({ _tag: "Failed", id: 1, message: "No such host", code: -105 })
			view.receive({ _tag: "Failed", id: 1, message: "Interrupted", code: -3 })
			view.receive({ _tag: "Failed", id: 1, message: "Unknown" })
			view.receive({ _tag: "Found", id: 1, request: 4, found: true })
			view.receive({ _tag: "Found", id: 1, request: 5, found: false })
			view.view.page.close()
			const events = yield* Fiber.join(heard)
			expect(
				events.filter((each) => each._tag === "LoadFailed" || each._tag === "FoundInPage"),
			).toEqual([
				PageEvent.LoadFailed({
					mainFrame: true,
					code: -105,
					description: "No such host",
					aborted: false,
				}),
				PageEvent.LoadFailed({
					mainFrame: true,
					code: -3,
					description: "Interrupted",
					aborted: true,
				}),
				PageEvent.LoadFailed({ mainFrame: true, code: -2, description: "Unknown", aborted: false }),
				PageEvent.FoundInPage({ requestId: 4, active: 0, matches: 1, uncounted: true }),
				PageEvent.FoundInPage({ requestId: 5, active: 0, matches: 0, uncounted: true }),
			])
		}).pipe(Effect.runPromise))
})

describe("A portable view's messages", () => {
	it("delivers the UI's sync request, and only a web page's media, back-to-tab and Widevine", () => {
		const { transport } = memoryEngine()
		const delivered: Array<readonly [string, unknown, boolean]> = []
		const view = (id: number, profile: string | null) =>
			makeView(
				transport,
				id,
				profile,
				(channel, message) => delivered.push([channel, message.payload, message.fromUiDocument]),
				() => {},
			)
		for (const each of [view(1, null), view(2, "default")]) {
			each.receive({ _tag: "Message", id: 0, channel: Channel.sync, payload: { _tag: "Now" } })
			each.receive({ _tag: "Message", id: 0, channel: Channel.command, payload: {} })
			each.receive({ _tag: "Message", id: 0, channel: Channel.media, payload: { title: "Song" } })
			each.receive({ _tag: "Message", id: 0, channel: Channel.backToTab, payload: null })
			each.receive({
				_tag: "Message",
				id: 0,
				channel: Channel.widevine,
				payload: { reason: "Refused" },
			})
		}
		expect(delivered).toEqual([
			[Channel.sync, { _tag: "Now" }, true],
			[Channel.command, {}, true],
			[Channel.media, { title: "Song" }, false],
			[Channel.backToTab, null, false],
			[Channel.widevine, { reason: "Refused" }, false],
		])
	})

	it("tells a page whether to draw dark for where the shell is sending it, not where it is, nor a new page for no address", () => {
		const memory = memoryEngine()
		const { view, receive } = makeView(
			{ ...memory.transport, features: ["AutoDarkMode"] },
			3,
			"default",
			() => {},
			() => {},
		)
		receive({ _tag: "Ready", id: 3 })
		const told = () =>
			memory.commands.flatMap((each) => (each.op === "autoDark" && each.id === 3 ? [each.value] : []))
		const dark = new Set(["https://reader.example/"])
		const rule = (address: string) => dark.has(address)
		// A new page has no address yet: nothing to tell until it is sent somewhere.
		Option.getOrThrow(view.page.setAutoDarkMode)(rule)
		expect(told()).toEqual([])
		view.page.load("https://reader.example/")
		expect(told()).toEqual([true])
		// Told again before the page is there: for where it is going.
		Option.getOrThrow(view.page.setAutoDarkMode)(rule)
		expect(told()).toEqual([true, true])
		receive({ _tag: "Commit", id: 3, url: "https://reader.example/" })
		receive({ _tag: "Finish", id: 3 })
		// Leaving for a site that is not dark, told again on the way: not dark.
		view.page.load("https://other.example/")
		Option.getOrThrow(view.page.setAutoDarkMode)(rule)
		expect(told().slice(-2)).toEqual([false, false])
		receive({ _tag: "Commit", id: 3, url: "https://other.example/" })
		// There, it is told for where it is.
		dark.add("https://other.example/")
		Option.getOrThrow(view.page.setAutoDarkMode)(rule)
		expect(told().at(-1)).toBe(true)
	})

	it("runs the media player's buttons in a web page, and sends it nothing else", () => {
		const memory = memoryEngine()
		const page = makeView(
			memory.transport,
			2,
			"default",
			() => {},
			() => {},
		)
		page.receive({ _tag: "Ready", id: 2 })
		for (const action of ["Play", "Pause", "PreviousTrack", "NextTrack", "Stop", 3])
			page.view.page.send(Channel.mediaAction, action)
		page.view.page.send(Channel.state, {})
		expect(memory.commands.filter((each) => each.op === "mediaAction" || each.op === "message")).toEqual([
			{ op: "mediaAction", id: 2, value: "play" },
			{ op: "mediaAction", id: 2, value: "pause" },
			{ op: "mediaAction", id: 2, value: "previoustrack" },
			{ op: "mediaAction", id: 2, value: "nexttrack" },
		])
	})
})

describe("A portable host's downloads", () => {
	const url = "https://files.example/notes.txt"
	/** Waits for the bucket's newest download to be as `ready` says. */
	const newest = (browser: Browser["Service"], ready: (download: Download) => boolean) =>
		Effect.gen(function* () {
			for (;;) {
				const [download] = browser.state().downloads
				if (download !== undefined && ready(download)) return download
				yield* Effect.sleep(1)
			}
		})
	const placed = (memory: ReturnType<typeof memoryEngine>) =>
		memory.commands.flatMap((each) => (each.op === "downloadTo" ? [each] : []))

	it("arrive beside their place, and take their name in Downloads once they are whole", () =>
		withBrowser((browser, memory, _engine, root) =>
			Effect.gen(function* () {
				const tab = browser.openTab("https://files.example/", true, "Today")
				const page = browser.contentsOf(tab)!
				yield* Effect.yieldNow
				const file = join(root, "Downloads", "notes.txt")
				const id = memory.downloads.start({
					profile: browser.session().profile,
					page: page.id,
					url,
					content: "twelve bytes",
				})
				expect(placed(memory)).toEqual([
					{ op: "downloadTo", id: 0, download: id, path: file + ".part" },
				])
				expect(browser.state().downloads).toMatchObject([
					{ name: "notes.txt", url, state: "Progressing", receivedBytes: 0, totalBytes: 12 },
				])
				memory.downloads.arrive(id, 5)
				yield* newest(browser, (each) => each.receivedBytes === 5)
				expect(existsSync(file)).toBe(false)
				memory.downloads.arrive(id)
				const done = yield* newest(browser, (each) => each.state === "Completed")
				expect(done).toMatchObject({ name: "notes.txt", receivedBytes: 12, totalBytes: 12 })
				expect(readFileSync(file, "utf8")).toBe("twelve bytes")
				expect(existsSync(file + ".part")).toBe(false)
			}),
		))

	it("leave nothing behind when the connection drops, and download again on Retry", () =>
		withBrowser((browser, memory, _engine, root) =>
			Effect.gen(function* () {
				const profile = browser.session().profile
				const file = join(root, "Downloads", "notes.txt")
				const first = memory.downloads.start({ profile, url, content: "whole file" })
				memory.downloads.arrive(first, 3)
				expect(readFileSync(file + ".part", "utf8")).toBe("who")
				memory.downloads.fail(first)
				const failed = yield* newest(browser, (each) => each.state === "Interrupted")
				expect(failed.receivedBytes).toBe(3)
				expect(existsSync(file + ".part")).toBe(false)
				browser.run(ShellCommand.cases.RetryDownload.make({ id: failed.id }))
				expect(memory.commands.findLast((each) => each.op === "download")).toEqual({
					op: "download",
					id: 0,
					profile,
					store: null,
					url,
				})
				while (memory.downloads.ids().length === 0) yield* Effect.sleep(1)
				const [again] = memory.downloads.ids()
				memory.downloads.arrive(again!)
				yield* newest(browser, (each) => each.state === "Completed")
				expect(browser.state().downloads).toHaveLength(1)
				expect(readFileSync(file, "utf8")).toBe(url)
			}),
		))

	it("stop and lose their file when cancelled from the bucket", () =>
		withBrowser((browser, memory, _engine, root) =>
			Effect.gen(function* () {
				const id = memory.downloads.start({ profile: browser.session().profile, url })
				memory.downloads.arrive(id, 4)
				const listed = yield* newest(browser, (each) => each.receivedBytes === 4)
				browser.run(ShellCommand.cases.CancelDownload.make({ id: listed.id }))
				expect(memory.commands.at(-1)).toEqual({ op: "downloadCancel", id: 0, download: id })
				yield* newest(browser, (each) => each.state === "Cancelled")
				expect(memory.downloads.ids()).toEqual([])
				expect(existsSync(join(root, "Downloads", "notes.txt.part"))).toBe(false)
				expect(existsSync(join(root, "Downloads", "notes.txt"))).toBe(false)
			}),
		))

	it("hold a file that runs code, unwritten, until the person keeps it", () => {
		const answer = Deferred.makeUnsafe<number>()
		return withBrowser(
			(browser, memory, _engine, root) =>
				Effect.gen(function* () {
					const id = memory.downloads.start({
						profile: browser.session().profile,
						url: "https://files.example/setup.dmg",
						content: "installer",
					})
					yield* newest(browser, (each) => each.state === "Paused")
					expect(placed(memory)).toEqual([])
					expect(memory.downloads.arrive(id)).toBe(false)
					Deferred.doneUnsafe(answer, Effect.succeed(0))
					while (placed(memory).length === 0) yield* Effect.sleep(1)
					expect(placed(memory)[0]?.path).toMatch(
						/[\\/]Downloads[\\/]Unconfirmed .+\.crdownload\.part$/,
					)
					memory.downloads.arrive(id)
					const kept = yield* newest(browser, (each) => each.state === "Completed")
					expect(kept.name).toBe("setup.dmg")
					expect(readFileSync(join(root, "Downloads", "setup.dmg"), "utf8")).toBe("installer")
				}),
			{ desktop: { ask: () => Deferred.await(answer) } },
		)
	})

	it("cancel a file that runs code before any of it is written when the person discards it", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				// The portable desktop's stand-in answers with the cancel button: Discard.
				const id = memory.downloads.start({
					profile: browser.session().profile,
					url: "https://files.example/setup.dmg",
				})
				yield* newest(browser, (each) => each.state === "Cancelled")
				expect(placed(memory)).toEqual([])
				expect(memory.commands).toContainEqual({ op: "downloadCancel", id: 0, download: id })
			}),
		))

	it("are a private profile's while it is open, in its store, and stop as it closes", () =>
		withBrowser((browser, memory, _engine, root) =>
			Effect.gen(function* () {
				browser.runUserAction("NewPrivateProfile", "Ui")
				while (!browser.privateOnScreen()) yield* Effect.sleep(1)
				const session = browser.session()
				session.download("https://private.example/secret.txt")
				expect(memory.commands.at(-1)).toEqual({
					op: "download",
					id: 0,
					profile: session.profile,
					store: null,
					url: "https://private.example/secret.txt",
				})
				while (memory.downloads.ids().length === 0) yield* Effect.sleep(1)
				const [id] = memory.downloads.ids()
				memory.downloads.arrive(id!, 3)
				yield* newest(browser, (each) => each.name === "secret.txt" && each.receivedBytes === 3)
				browser.runUserAction("ClosePrivateProfile", "Ui")
				while (browser.privateOnScreen()) yield* Effect.sleep(1)
				expect(memory.commands).toContainEqual({ op: "downloadCancel", id: 0, download: id })
				expect(browser.state().downloads).toEqual([])
				expect(existsSync(join(root, "Downloads", "secret.txt.part"))).toBe(false)
				// One the host only now says started has no session left to keep it.
				const late = memory.downloads.start({ profile: session.profile, url })
				expect(memory.commands.at(-1)).toEqual({ op: "downloadCancel", id: 0, download: late })
				expect(browser.state().downloads).toEqual([])
			}),
		))

	it("go on when the page they came from closes", () =>
		withBrowser((browser, memory, _engine, root) =>
			Effect.gen(function* () {
				const tab = browser.openTab("https://files.example/", true, "Today")
				const page = browser.contentsOf(tab)!
				yield* Effect.yieldNow
				const id = memory.downloads.start({ profile: browser.session().profile, page: page.id, url })
				memory.downloads.arrive(id, 2)
				browser.close(tab)
				expect(page.isDestroyed()).toBe(true)
				memory.downloads.arrive(id)
				yield* newest(browser, (each) => each.state === "Completed")
				expect(memory.commands.some((each) => each.op === "downloadCancel")).toBe(false)
				expect(readFileSync(join(root, "Downloads", "notes.txt"), "utf8")).toBe(url)
			}),
		))

	it("show how far they are under the app's icon, and leave the window for the Finder once whole", () =>
		withBrowser((browser, memory, _engine, root) =>
			Effect.gen(function* () {
				const bar = () =>
					memory.commands.flatMap((each) =>
						each.op === "dockProgress" ? [[each.shown, each.value] as const] : [],
					)
				const dragged = () =>
					memory.commands.flatMap((each) => (each.op === "dragFile" ? [each] : []))
				const id = memory.downloads.start({
					profile: browser.session().profile,
					url,
					content: "twelve bytes",
				})
				const arriving = yield* newest(browser, (each) => each.state === "Progressing")
				expect(bar().at(-1)).toEqual([true, 0])
				// What is still arriving is not a file to hand to another app.
				browser.run(ShellCommand.cases.DragDownload.make({ id: arriving.id }))
				expect(dragged()).toEqual([])
				memory.downloads.arrive(id, 3)
				yield* newest(browser, (each) => each.receivedBytes === 3)
				expect(bar().at(-1)).toEqual([true, 0.25])
				memory.downloads.arrive(id)
				const done = yield* newest(browser, (each) => each.state === "Completed")
				// The bar goes once the file has its name, a moment after its last byte.
				while (bar().at(-1)?.[0] !== false) yield* Effect.sleep(1)
				expect(bar().at(-1)).toEqual([false, null])
				browser.run(ShellCommand.cases.DragDownload.make({ id: done.id }))
				const overlay = memory.commands.find(
					(each) => each.op === "ui" && each.query.view === "overlay",
				)
				expect(dragged()).toEqual([
					{ op: "dragFile", id: overlay?.id, value: join(root, "Downloads", "notes.txt") },
				])
			}),
		))

	/** A host's downloads with no browser: each is kept in `folder` under the name it suggests. */
	const carrying = (folder: string, keep = true) => {
		const memory = memoryEngine()
		const items: Array<EngineDownload> = []
		const downloads = makeDownloads(
			memory.transport,
			(profile) =>
				profile === "closed"
					? undefined
					: (item) => {
							items.push(item)
							if (keep) item.saveTo(join(folder, item.suggestedName))
						},
			() => undefined,
		)
		memory.transport.listen(
			Event.matchOrElse(
				{
					Download: downloads.started,
					DownloadProgress: downloads.progressed,
					DownloadDone: downloads.ended,
				},
				() => {},
			),
		)
		return { memory, items }
	}

	it("pause where they are, resume from there, and say each change", () =>
		withBrowser((_browser, _memory, _engine, root) =>
			Effect.gen(function* () {
				const { memory, items } = carrying(root)
				const id = memory.downloads.start({ profile: "default", url, content: "0123456789" })
				const item = items[0]!
				const heard = yield* Effect.forkChild(Stream.runCollect(item.events))
				yield* Effect.yieldNow
				memory.downloads.arrive(id, 4)
				item.pause()
				expect(item.state()).toBe("Paused")
				expect(memory.commands.at(-1)).toEqual({ op: "downloadPause", id: 0, download: id })
				expect(memory.downloads.arrive(id)).toBe(false)
				expect(item.receivedBytes()).toBe(4)
				item.resume()
				expect(item.state()).toBe("Progressing")
				expect(memory.commands.at(-1)).toEqual({ op: "downloadResume", id: 0, download: id })
				memory.downloads.arrive(id)
				expect(item.state()).toBe("Completed")
				expect(item.receivedBytes()).toBe(10)
				expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe("0123456789")
				expect(yield* Fiber.join(heard)).toEqual([
					DownloadEvent.Updated(),
					DownloadEvent.Updated(),
					DownloadEvent.Updated(),
					DownloadEvent.Updated(),
					DownloadEvent.Done({ state: "Completed" }),
				])
				// Nothing more is said of one that ended.
				item.pause()
				item.cancel()
				expect(item.state()).toBe("Completed")
				expect(memory.commands.at(-1)).toEqual({ op: "downloadResume", id: 0, download: id })
			}),
		))

	it("end, cut off, when the host cannot resume what a pause stopped", () =>
		withBrowser((_browser, _memory, _engine, root) =>
			Effect.sync(() => {
				const { memory, items } = carrying(root)
				const id = memory.downloads.start({ profile: "default", url, resumable: false })
				memory.downloads.arrive(id, 2)
				items[0]!.pause()
				expect(items[0]!.state()).toBe("Interrupted")
				expect(existsSync(join(root, "notes.txt.part"))).toBe(false)
			}),
		))

	it("keep their file in the folder whatever name the site gives, and replace what a crash left", () =>
		withBrowser((_browser, _memory, _engine, root) =>
			Effect.sync(() => {
				const { memory, items } = carrying(root)
				writeFileSync(join(root, "evil.sh.part"), "left by a crash")
				const id = memory.downloads.start({ profile: "default", url, name: "../../evil.sh" })
				expect(items[0]!.suggestedName).toBe("evil.sh")
				memory.downloads.arrive(id)
				expect(readFileSync(join(root, "evil.sh"), "utf8")).toBe(url)
				memory.downloads.start({ profile: "default", url, name: ".." })
				expect(items[1]!.suggestedName).toBe("download")
			}),
		))

	it("are cancelled when their session is closed, or does not say where they go", () =>
		withBrowser((_browser, _memory, _engine, root) =>
			Effect.sync(() => {
				const closed = carrying(root)
				const unheard = closed.memory.downloads.start({ profile: "closed", url })
				expect(closed.items).toEqual([])
				expect(closed.memory.commands).toEqual([{ op: "downloadCancel", id: 0, download: unheard }])
				const unplaced = carrying(root, false)
				const id = unplaced.memory.downloads.start({ profile: "default", url })
				expect(unplaced.memory.commands).toEqual([{ op: "downloadCancel", id: 0, download: id }])
				expect(unplaced.items[0]!.state()).toBe("Cancelled")
			}),
		))
})

describe("A portable host's quit", () => {
	/** A host that sends its quits to the browser, with what it was told of each. */
	const routed = (asked = true) => {
		const told: Array<string> = []
		const quits = { asked: () => asked, answered: (going: boolean) => void told.push(String(going)) }
		return { told, desktop: { quits } }
	}
	const settled = (told: ReadonlyArray<string>) =>
		Effect.gen(function* () {
			while (told.at(-1) !== "true") yield* Effect.sleep(1)
		})
	/**
	 * Closes the tabs the browser opened with, so no page is left to run its `unload` before a quit
	 * (`guardPages`), which these leave out to see the host's quit alone.
	 */
	const withoutPages = (browser: Browser["Service"]) =>
		Effect.gen(function* () {
			for (const { id } of browser.state().tabs) browser.run(ShellCommand.cases.CloseTab.make({ id }))
			yield* until(() => browser.state().tabs.length === 0)
		})

	/**
	 * A host that holds its quits as a logout's (`AppHost.swift`): from the quit until it is answered, and
	 * for five seconds at most, after which it quits Bark itself. The person answers "Leave this site?" with
	 * `button` (once `answer` is done, if given) and takes longer than five seconds over it: a quit still held
	 * as they answer was ended under the question (`timed out`). What the host was told, and what was asked.
	 */
	const loggingOut = (button: number, answer?: Deferred.Deferred<void>) => {
		const told: Array<string> = []
		let held = false
		const quits = {
			asked: () => true,
			answered: (going: boolean) => {
				held = false
				told.push(String(going))
			},
		}
		const asked: Array<string> = []
		const ask = (_: unknown, box: { readonly message: string }) =>
			Effect.gen(function* () {
				asked.push(box.message)
				if (answer !== undefined) yield* Deferred.await(answer)
				if (held) told.push("timed out")
				return button
			})
		const quit = (desktop: { readonly quit: () => void }) => {
			held = true
			desktop.quit()
		}
		return { told, asked, quit, desktop: { quits, ask } }
	}
	/** The page of the tab on screen, which the memory engine numbers. */
	const shownPage = (browser: Browser["Service"]) => Number(browser.contentsOf(browser.activeTabId()!)!.id)

	// A logout held while pages unload without asking; a page that asks lets it go first, never under the question.
	it("holds a logout while a live page unloads, and lets it go once, unasked", () => {
		const host = loggingOut(1)
		return withBrowser(
			(browser, memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* until(
						() =>
							browser.activeTabId() !== null &&
							browser.contentsOf(browser.activeTabId()!) !== undefined,
					)
					const page = shownPage(browser)
					host.quit(desktop)
					yield* settled(host.told)
					expect(host.told).toEqual(["true"])
					expect(host.asked).toEqual([])
					expect(memory.commands.some((cmd) => cmd.op === "tryClose" && cmd.id === page)).toBe(true)
				}),
			{ desktop: host.desktop },
		)
	})

	/** The window's own shows and hides the shell sent from `from` on, in order. */
	const showsAndHides = (
		memory: { readonly commands: ReadonlyArray<{ readonly op: string }> },
		from: number,
	) =>
		memory.commands
			.slice(from)
			.map((cmd) => cmd.op)
			.filter((op) => op === "hide" || op === "show")

	// A quit is seen to happen at once: the window goes while the pages run their `unload`, not after.
	it("takes the window off screen at once while its pages unload", () => {
		const host = loggingOut(1)
		return withBrowser(
			(browser, memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* until(
						() =>
							browser.activeTabId() !== null &&
							browser.contentsOf(browser.activeTabId()!) !== undefined,
					)
					const from = memory.commands.length
					host.quit(desktop)
					expect(host.told).toEqual([])
					expect(showsAndHides(memory, from)).toEqual(["hide"])
					yield* settled(host.told)
					expect(host.told).toEqual(["true"])
				}),
			{ desktop: host.desktop },
		)
	})

	it("brings the window back to ask when a page asks to stay", () => {
		const host = loggingOut(1)
		return withBrowser(
			(browser, memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* until(
						() =>
							browser.activeTabId() !== null &&
							browser.contentsOf(browser.activeTabId()!) !== undefined,
					)
					memory.asking.add(shownPage(browser))
					const from = memory.commands.length
					host.quit(desktop)
					yield* until(() => host.asked.length > 0)
					expect(showsAndHides(memory, from)).toEqual(["hide", "show"])
				}),
			{ desktop: host.desktop },
		)
	})

	it("lets a held quit go before Leave this site?, and quits once it is answered Leave", () => {
		const host = loggingOut(0)
		return withBrowser(
			(browser, memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* until(
						() =>
							browser.activeTabId() !== null &&
							browser.contentsOf(browser.activeTabId()!) !== undefined,
					)
					memory.asking.add(shownPage(browser))
					host.quit(desktop)
					yield* settled(host.told)
					// The question let the held quit go first: it had all the time it took, and Leave quit Bark.
					expect(host.told).toEqual(["false", "true"])
					expect(host.asked).toEqual(["Leave this site?"])
				}),
			{ desktop: host.desktop },
		)
	})

	it("settles quit once when the renderer goes while the leave question is open", () => {
		const answer = Deferred.makeUnsafe<void>()
		const host = loggingOut(1, answer)
		return withBrowser(
			(browser, memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* TestClock.adjust(100)
					const id = shownPage(browser)
					memory.asking.add(id)
					host.quit(desktop)
					yield* TestClock.adjust(100)
					expect(host.asked).toEqual(["Leave this site?"])
					expect(host.told).toEqual(["false"])
					memory.emit({ _tag: "Crash", id })
					yield* TestClock.adjust(100)
					expect(host.told).toEqual(["false", "true"])
					Deferred.doneUnsafe(answer, Exit.void)
					yield* TestClock.adjust("4 seconds")
					expect(host.told).toEqual(["false", "true"])
				}),
			{ runtime: memoryBrowser().pipe(Layer.provideMerge(TestClock.layer())), desktop: host.desktop },
		)
	})

	it("lets a held quit go before Leave this site?, and keeps the page on Stay", () => {
		const host = loggingOut(1)
		return withBrowser(
			(browser, memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* until(
						() =>
							browser.activeTabId() !== null &&
							browser.contentsOf(browser.activeTabId()!) !== undefined,
					)
					const id = browser.activeTabId()!
					memory.asking.add(shownPage(browser))
					host.quit(desktop)
					yield* until(() => host.told.length > 0)
					yield* Effect.sleep(5)
					expect(host.told).toEqual(["false"])
					expect(host.asked).toEqual(["Leave this site?"])
					expect(browser.contentsOf(id)?.isDestroyed()).toBe(false)
				}),
			{ desktop: host.desktop },
		)
	})

	it("lets a held quit go at once when Leave this site? is already showing, and quits on Leave", () => {
		const answer = Deferred.makeUnsafe<void>()
		const host = loggingOut(0, answer)
		return withBrowser(
			(browser, memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* until(
						() =>
							browser.activeTabId() !== null &&
							browser.contentsOf(browser.activeTabId()!) !== undefined,
					)
					const id = browser.activeTabId()!
					memory.asking.add(shownPage(browser))
					browser.run(ShellCommand.cases.CloseTab.make({ id }))
					yield* until(() => host.asked.length > 0)
					host.quit(desktop)
					// Told no now, before the person answers: nothing ends Bark under the question.
					yield* until(() => host.told.length > 0)
					expect(host.told).toEqual(["false"])
					Deferred.doneUnsafe(answer, Exit.void)
					yield* settled(host.told)
					expect(host.told).toEqual(["false", "true"])
					expect(host.asked).toEqual(["Leave this site?"])
				}),
			{ desktop: host.desktop },
		)
	})

	it("lets a second held quit go at once while Leave this site? is still showing, and quits on Leave", () => {
		const answer = Deferred.makeUnsafe<void>()
		const host = loggingOut(0, answer)
		return withBrowser(
			(browser, memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* until(
						() =>
							browser.activeTabId() !== null &&
							browser.contentsOf(browser.activeTabId()!) !== undefined,
					)
					memory.asking.add(shownPage(browser))
					host.quit(desktop)
					yield* until(() => host.asked.length > 0 && host.told.length > 0)
					expect(host.told).toEqual(["false"])
					// The Dock's Quit, or a logout, again with the question open: it is not held under it either.
					host.quit(desktop)
					expect(host.told).toEqual(["false", "false"])
					Deferred.doneUnsafe(answer, Exit.void)
					yield* settled(host.told)
					expect(host.told).toEqual(["false", "false", "true"])
					expect(host.asked).toEqual(["Leave this site?"])
				}),
			{ desktop: host.desktop },
		)
	})

	it("lets each held quit go at once while a closing tab's Leave this site? is showing", () => {
		const answer = Deferred.makeUnsafe<void>()
		const host = loggingOut(0, answer)
		return withBrowser(
			(browser, memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* until(
						() =>
							browser.activeTabId() !== null &&
							browser.contentsOf(browser.activeTabId()!) !== undefined,
					)
					memory.asking.add(shownPage(browser))
					browser.run(ShellCommand.cases.CloseTab.make({ id: browser.activeTabId()! }))
					yield* until(() => host.asked.length > 0)
					host.quit(desktop)
					expect(host.told).toEqual(["false"])
					host.quit(desktop)
					expect(host.told).toEqual(["false", "false"])
					Deferred.doneUnsafe(answer, Exit.void)
					yield* settled(host.told)
					expect(host.told).toEqual(["false", "false", "true"])
				}),
			{ desktop: host.desktop },
		)
	})

	it("takes a closing tab out of sight at once, and brings it back to ask when its page asks to stay", () => {
		const answer = Deferred.makeUnsafe<void>()
		const host = loggingOut(1, answer)
		return withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					const first = yield* loadedTab(browser, "https://a.example/")
					const second = yield* loadedTab(browser, "https://b.example/")
					memory.asking.add(Number(second.page.id))
					browser.run(ShellCommand.cases.CloseTab.make({ id: second.id }))
					// Gone from the sidebar and the screen before its page has had its say.
					expect(browser.state().tabs.some((tab) => tab.id === second.id)).toBe(false)
					expect(browser.activeTabId()).toBe(first.id)
					// The page asks: its tab is back, on screen, while the person is asked.
					yield* until(() => host.asked.length > 0)
					expect(browser.state().tabs.some((tab) => tab.id === second.id)).toBe(true)
					expect(browser.activeTabId()).toBe(second.id)
					// Stay keeps it, past the deadline that closes a page that never answers.
					Deferred.doneUnsafe(answer, Exit.void)
					yield* Effect.sleep(3_100)
					expect(browser.state().tabs.some((tab) => tab.id === second.id)).toBe(true)
					expect(second.page.isDestroyed()).toBe(false)
				}),
			{ desktop: host.desktop },
		)
	})

	it("asks before quitting only where the host sends its quits here", async () => {
		const lacks = (desktop?: ReturnType<typeof routed>["desktop"]) => {
			let found: ReadonlyArray<string> = []
			return withBrowser(
				(browser) =>
					Effect.sync(() => {
						found = browser.state().unsupported ?? []
					}),
				{ desktop },
			).then(() => found)
		}
		expect(await lacks()).toContain("QuitConfirmation")
		expect(await lacks(routed().desktop)).not.toContain("QuitConfirmation")
	})

	it("stops at a guard, then tells who started, saves and holds, and goes once", () => {
		const { told, desktop: host } = routed()
		return withBrowser(
			(browser, _memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* withoutPages(browser)
					let allowed = false
					desktop.guardQuit(() => {
						told.push("guard")
						return allowed
					})
					desktop.beforeQuit(() => told.push("before"))
					desktop.willQuit(() => told.push("will"))
					desktop.holdQuit(Effect.sync(() => void told.push("held")))
					desktop.quit()
					expect(told).toEqual(["guard", "false"])
					allowed = true
					desktop.quit()
					yield* until(() => told.includes("held"))
					// Gone, a second quit starts nothing again, and is told so.
					desktop.quit()
					yield* Effect.sleep(5)
					// The host is told to go before what the quit holds for is sent: its window goes at once.
					expect(told).toEqual([
						"guard",
						"false",
						"guard",
						"before",
						"will",
						"true",
						"held",
						"true",
					])
				}),
			{ desktop: host },
		)
	})

	it("lets the host go at once while the quit holds, and answers a second quit so too", () => {
		const { told, desktop: host } = routed()
		return withBrowser(
			(browser, _memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* withoutPages(browser)
					const release = yield* Deferred.make<void>()
					desktop.beforeQuit(() => told.push("before"))
					desktop.holdQuit(Deferred.await(release))
					desktop.quit()
					desktop.quit()
					// Told before what the quit holds for is done: the window does not wait on a flush.
					expect(told).toEqual(["before", "true", "true"])
					yield* Deferred.succeed(release, undefined)
				}),
			{ desktop: host },
		)
	})

	it("is gone only once what the quit holds for is done", () => {
		const { told, desktop: host } = routed()
		return withBrowser(
			(browser, _memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					yield* withoutPages(browser)
					const release = yield* Deferred.make<void>()
					desktop.holdQuit(
						Effect.andThen(
							Deferred.await(release),
							Effect.sync(() => told.push("sent")),
						),
					)
					desktop.quit()
					const gone = yield* Effect.forkChild(desktop.quitGone)
					yield* Effect.sleep(5)
					expect(gone.pollUnsafe()).toBeUndefined()
					yield* Deferred.succeed(release, undefined)
					yield* Fiber.join(gone)
					expect(told).toEqual(["true", "sent"])
				}),
			{ desktop: host },
		)
	})

	it("asks no guard on a signal, with nobody to answer", () => {
		const { told, desktop: host } = routed(false)
		return withBrowser(
			(_browser, _memory, _engine, _root, desktop) =>
				Effect.gen(function* () {
					desktop.guardQuit(() => {
						told.push("guard")
						return false
					})
					desktop.beforeQuit(() => told.push("before"))
					desktop.quit()
					yield* settled(told)
					expect(told).toEqual(["before", "true"])
				}),
			{ desktop: host },
		)
	})

	it("is not guarded on a host with nothing to ask with, and still saves first", () =>
		withBrowser((_browser, _memory, _engine, _root, desktop) =>
			Effect.sync(() => {
				const told: Array<string> = []
				desktop.guardQuit(() => false)
				desktop.beforeQuit(() => told.push("before"))
				desktop.willQuit(() => told.push("will"))
				desktop.quit()
				expect(told).toEqual(["before", "will"])
			}),
		))

	it("tells what listens that a question is about to show, and says none shows once it is answered", () =>
		withBrowser((browser, _memory, _engine, _root, desktop) =>
			Effect.gen(function* () {
				const told: Array<string> = []
				desktop.asking(() => told.push("asking"))
				const box = {
					kind: "Question",
					message: "Leave this site?",
					buttons: ["Leave", "Stay"],
				} as const
				const window = browser.window
				expect(desktop.isAsking()).toBe(false)
				expect(yield* desktop.ask(window, box)).toBe(0)
				desktop.askNow(window, box)
				yield* desktop.askWithCheckbox(window, box, "Don't ask again")
				expect(told).toEqual(["asking", "asking", "asking"])
				expect(desktop.isAsking()).toBe(false)
			}),
		))
})

/** An open tab whose page has loaded, so nothing of its first navigation is still to be heard. */
const loadedTab = (browser: Browser["Service"], url: string) =>
	Effect.gen(function* () {
		const id = browser.openTab(url, true, "Today")
		const page = browser.contentsOf(id)!
		const title = new URL(url).hostname
		while (browser.state().tabs.find((tab) => tab.id === id)?.title !== title) yield* Effect.sleep(1)
		return { id, page }
	})
const until = (ready: () => boolean) =>
	Effect.gen(function* () {
		while (!ready()) yield* Effect.sleep(1)
	})

describe("What a portable host's page asks the browser", () => {
	it("opens a link where it was pressed for: a tab behind, a tab in front, or a window", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const { id, page } = yield* loadedTab(browser, "https://a.example/")
				const tabs = () => browser.state().tabs.map((tab) => tab.url)
				memory.emit({
					_tag: "Open",
					id: page.id,
					url: "https://a.example/behind",
					disposition: "BackgroundTab",
				})
				expect(tabs()).toContain("https://a.example/behind")
				expect(browser.activeTabId()).toBe(id)
				// The sidebar is told, so it brings the new row into view as Arc's does.
				const behind = browser.state().tabs.find((tab) => tab.url === "https://a.example/behind")
				expect(browser.state().openedBehind).toBe(behind?.id)
				memory.emit({
					_tag: "Open",
					id: page.id,
					url: "https://a.example/window",
					disposition: "NewWindow",
				})
				expect(tabs()).not.toContain("https://a.example/window")
				expect(memory.commands.at(-1)).toEqual({
					op: "popup",
					id: page.id,
					url: "https://a.example/window",
				})
				// A page may not open a file, in a tab or a window.
				memory.emit({ _tag: "Open", id: page.id, url: "file:///etc/hosts", disposition: "NewWindow" })
				expect(memory.commands.filter((each) => each.op === "popup")).toHaveLength(1)
				// A host that says no place means a tab in front, as a plain `target=_blank` link does.
				memory.emit({ _tag: "Open", id: page.id, url: "https://b.example/front" })
				expect(tabs()).toContain("https://b.example/front")
				expect(browser.activeTabId()).not.toBe(id)
				// Once another tab is open, the one behind is no longer news, even back on the tab it came
				// from, and even when nothing was sent while the other was open.
				const front = browser.activeTabId()!
				browser.run(ShellCommand.cases.SelectTab.make({ id }))
				memory.emit({
					_tag: "Open",
					id: page.id,
					url: "https://a.example/again",
					disposition: "BackgroundTab",
				})
				browser.run(ShellCommand.cases.SelectTab.make({ id: front }))
				browser.run(ShellCommand.cases.SelectTab.make({ id }))
				expect(browser.activeTabId()).toBe(id)
				expect(browser.state().openedBehind).toBeNull()
				// A tab an agent or an extension opens behind is not the person's, so the sidebar stays put.
				browser.openTab("https://agent.example/", false, "Today")
				expect(browser.activeTabId()).toBe(id)
				expect(browser.state().openedBehind).toBeNull()
			}),
		))

	it("asks the person to sign in, and answers the server with what they typed or with nothing", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const { page } = yield* loadedTab(browser, "https://a.example/")
				const answers = () => memory.commands.filter((each) => each.op === "credentials")
				memory.emit({
					_tag: "SignIn",
					id: page.id,
					serial: 7,
					host: "a.example",
					realm: "Staff",
					proxy: false,
				})
				yield* until(() => browser.state().signIn !== null)
				const asked = browser.state().signIn!
				expect(asked).toMatchObject({ host: "a.example", realm: "Staff", proxy: false })
				expect(browser.state().overlay).toMatchObject({ _tag: "SignIn" })
				expect(answers()).toEqual([])
				browser.run(
					ShellCommand.cases.AnswerSignIn.make({
						id: asked.id,
						credentials: { username: "ada", password: "lovelace" },
					}),
				)
				yield* until(() => answers().length === 1)
				expect(answers()).toEqual([
					{ op: "credentials", id: page.id, serial: 7, username: "ada", password: "lovelace" },
				])
				memory.emit({
					_tag: "SignIn",
					id: page.id,
					serial: 8,
					host: "proxy.example:3128",
					realm: "",
					proxy: true,
				})
				yield* until(() => browser.state().signIn !== null)
				browser.run(
					ShellCommand.cases.AnswerSignIn.make({
						id: browser.state().signIn!.id,
						credentials: null,
					}),
				)
				yield* until(() => answers().length === 2)
				expect(answers()[1]).toEqual({ op: "credentials", id: page.id, serial: 8 })
				// A page that is gone has nobody to ask: the server is answered at once.
				memory.emit({
					_tag: "SignIn",
					id: 9999,
					serial: 9,
					host: "a.example",
					realm: "",
					proxy: false,
				})
				expect(answers()[2]).toEqual({ op: "credentials", id: 9999, serial: 9 })
			}),
		))

	it("asks before going on to a site whose certificate is not trusted, once for the session", () => {
		let asked = 0
		return withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					const { id, page } = yield* loadedTab(browser, "https://bad.example/")
					const answers = () => memory.commands.filter((each) => each.op === "trust")
					const tab = () => browser.state().tabs.find((each) => each.id === id)
					const untrusted = {
						_tag: "Certificate",
						id: page.id,
						url: "https://bad.example/",
						error: "net::ERR_CERT_DATE_INVALID",
						fingerprint: "sha256/abc",
					} as const
					// What a page loads is refused without a question, as Chrome refuses it.
					memory.emit({ ...untrusted, serial: 1, mainFrame: false })
					expect(answers()).toEqual([{ op: "trust", id: page.id, serial: 1, value: false }])
					expect(asked).toBe(0)
					expect(tab()?.certificateError).toBe(false)
					memory.emit({ ...untrusted, serial: 2, mainFrame: true })
					yield* until(() => answers().length === 2)
					expect(answers()[1]).toEqual({ op: "trust", id: page.id, serial: 2, value: true })
					expect(asked).toBe(1)
					expect(tab()?.certificateError).toBe(true)
					// Every connection to the site asks the browser again, which remembers the answer.
					memory.emit({ ...untrusted, serial: 3, mainFrame: false })
					yield* until(() => answers().length === 3)
					expect(answers()[2]).toEqual({ op: "trust", id: page.id, serial: 3, value: true })
					expect(asked).toBe(1)
				}),
			{
				desktop: {
					ask: (_, box) => {
						asked += 1
						return Effect.succeed(box.buttons?.indexOf("Visit Anyway") ?? 0)
					},
				},
			},
		)
	})

	it("refuses an untrusted certificate when the person goes back", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const { id, page } = yield* loadedTab(browser, "https://bad.example/")
				memory.emit({
					_tag: "Certificate",
					id: page.id,
					serial: 4,
					url: "https://bad.example/",
					error: "net::ERR_CERT_AUTHORITY_INVALID",
					fingerprint: "sha256/abc",
					mainFrame: true,
				})
				yield* until(() => memory.commands.some((each) => each.op === "trust"))
				expect(memory.commands.findLast((each) => each.op === "trust")).toEqual({
					op: "trust",
					id: page.id,
					serial: 4,
					value: false,
				})
				expect(browser.state().tabs.find((each) => each.id === id)?.certificateError).toBe(false)
			}),
		))

	it("asks before a link opens another app, and opens nothing it was not allowed to", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const { page } = yield* loadedTab(browser, "https://a.example/")
				const answers = () => memory.commands.filter((each) => each.op === "external")
				const link = {
					_tag: "External",
					id: page.id,
					url: "mailto:someone@b.example",
					app: "Mail.app",
					source: "https://a.example/",
					mainFrame: true,
				} as const
				memory.emit({ ...link, serial: 1 })
				yield* until(() => browser.state().prompt !== null)
				const prompt = browser.state().prompt!
				expect(prompt).toMatchObject({
					origin: "https://a.example",
					permissions: ["Apps"],
					link: { scheme: "mailto", app: "Mail" },
				})
				expect(answers()).toEqual([])
				browser.run(
					ShellCommand.cases.AnswerPermissionPrompt.make({ id: prompt.id, answer: "Dismiss" }),
				)
				yield* until(() => answers().length === 1)
				expect(answers()[0]).toEqual({ op: "external", id: page.id, serial: 1, value: false })
				// What no app is ever opened for is refused without a question.
				memory.emit({ ...link, serial: 2, url: "javascript:alert(1)" })
				expect(answers()[1]).toEqual({ op: "external", id: page.id, serial: 2, value: false })
				expect(browser.state().prompt).toBeNull()
			}),
		))

	it("opens the link in another app once the person allows it", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const { page } = yield* loadedTab(browser, "https://a.example/")
				memory.emit({
					_tag: "External",
					id: page.id,
					serial: 5,
					url: "zoommtg://join?confno=1",
					source: "https://a.example/",
					mainFrame: true,
				})
				yield* until(() => browser.state().prompt !== null)
				const prompt = browser.state().prompt!
				expect(prompt.link).toEqual({ scheme: "zoommtg", app: null })
				browser.run(
					ShellCommand.cases.AnswerPermissionPrompt.make({ id: prompt.id, answer: "AllowOnce" }),
				)
				yield* until(() => memory.commands.some((each) => each.op === "external"))
				expect(memory.commands.findLast((each) => each.op === "external")).toEqual({
					op: "external",
					id: page.id,
					serial: 5,
					value: true,
				})
			}),
		))

	it("asks before a page uses the camera and the microphone, and answers the host as the person did", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const { page } = yield* loadedTab(browser, "https://call.example/")
				const answers = () => memory.commands.filter((each) => each.op === "permission")
				memory.emit({
					_tag: "Permission",
					id: page.id,
					serial: 7,
					permissions: ["Camera", "Microphone"],
					source: "https://call.example",
					mainFrame: true,
				})
				yield* until(() => browser.state().prompt !== null)
				const prompt = browser.state().prompt!
				expect(prompt).toMatchObject({
					origin: "https://call.example",
					permissions: ["Camera", "Microphone"],
					link: null,
				})
				expect(answers()).toEqual([])
				browser.run(
					ShellCommand.cases.AnswerPermissionPrompt.make({ id: prompt.id, answer: "Allow" }),
				)
				yield* until(() => answers().length === 1)
				expect(answers()[0]).toEqual({ op: "permission", id: page.id, serial: 7, value: true })
				// What was allowed for the site is not asked again.
				memory.emit({
					_tag: "Permission",
					id: page.id,
					serial: 8,
					permissions: ["Camera"],
					source: "https://call.example",
					mainFrame: true,
				})
				yield* until(() => answers().length === 2)
				expect(answers()[1]).toEqual({ op: "permission", id: page.id, serial: 8, value: true })
				expect(browser.state().prompt).toBeNull()
			}),
		))

	it("asks over a Little Arc's page, as a command line tool's sign-in there needs, and answers the host", () =>
		withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					yield* loadedTab(browser, "https://signin.example/")
					const main = memory.commands.find((each) => each.op === "window")!
					const answers = () => memory.commands.filter((each) => each.op === "permission")
					const openLittle = Effect.gen(function* () {
						memory.emit({ _tag: "Shortcut", id: main.id, key: "⌃⌥⌘N" })
						yield* until(() => browser.state().littleArcs[0]?.loading === false)
						return memory.commands.findLast((each) => each.op === "create")!.id
					})
					const asks = (id: number, serial: number, permission: "LocalNetwork" | "Location") =>
						memory.emit({
							_tag: "Permission",
							id,
							serial,
							permissions: [permission],
							source: "https://signin.example",
							mainFrame: true,
						})
					const little = yield* openLittle
					asks(little, 1, "LocalNetwork")
					yield* until(() => browser.state().littleArcs[0]?.prompt != null)
					expect(browser.state().littleArcs[0]?.prompt).toMatchObject({
						origin: "https://signin.example",
						permissions: ["LocalNetwork"],
					})
					// It is asked over the Little Arc, in a view of its own, and not in the main window.
					expect(
						memory.commands.some(
							(each) => each.op === "createUi" && each.role === "littlePrompt",
						),
					).toBe(true)
					expect(browser.state().prompt).toBeNull()
					expect(answers()).toEqual([])
					const { id } = browser.state().littleArcs[0]!.prompt!
					browser.run(ShellCommand.cases.AnswerPermissionPrompt.make({ id, answer: "AllowOnce" }))
					yield* until(() => answers().length === 1)
					expect(answers()[0]).toEqual({ op: "permission", id: little, serial: 1, value: true })
					expect(browser.state().littleArcs[0]?.prompt).toBeNull()
					// Asked something else and moved into the main window before it is answered, the tab asks it.
					const window = memory.commands.findLast(
						(each) => each.op === "window" && each.role === "little",
					)!
					asks(little, 2, "Location")
					yield* until(() => browser.state().littleArcs[0]?.prompt != null)
					memory.emit({ _tag: "Key", id: window.id, active: true })
					memory.emit({ _tag: "Shortcut", id: window.id, key: "⌘O" })
					yield* until(
						() => browser.state().littleArcs.length === 0 && browser.state().prompt !== null,
					)
					browser.run(
						ShellCommand.cases.AnswerPermissionPrompt.make({
							id: browser.state().prompt!.id,
							answer: "Allow",
						}),
					)
					yield* until(() => answers().length === 2)
					expect(answers()[1]).toEqual({ op: "permission", id: little, serial: 2, value: true })
				}),
			{ desktop: { prefersReducedMotion: () => true } },
		))

	it("refuses what a Little Arc's page asked once it goes elsewhere or closes", () =>
		withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					yield* loadedTab(browser, "https://signin.example/")
					const main = memory.commands.find((each) => each.op === "window")!
					const answers = () => memory.commands.filter((each) => each.op === "permission")
					memory.emit({ _tag: "Shortcut", id: main.id, key: "⌃⌥⌘N" })
					yield* until(() => browser.state().littleArcs[0]?.loading === false)
					const little = memory.commands.findLast((each) => each.op === "create")!.id
					const asking = {
						_tag: "Permission",
						permissions: ["LocalNetwork"],
						source: "https://signin.example",
						mainFrame: true,
					} as const
					memory.emit({ ...asking, id: little, serial: 1 })
					yield* until(() => browser.state().littleArcs[0]?.prompt != null)
					// Its view lies over the page, under the toolbar, whose buttons still work.
					const view = memory.commands.findLast(
						(each) => each.op === "createUi" && each.role === "littlePrompt",
					)!
					expect(
						memory.commands.findLast((each) => each.op === "bounds" && each.id === view.id),
					).toMatchObject({ rect: { x: 0, y: LITTLE_ARC_TOOLBAR_HEIGHT } })
					memory.emit({ _tag: "Commit", id: little, url: "https://elsewhere.example/" })
					yield* until(() => answers().length === 1)
					expect(answers()[0]).toEqual({ op: "permission", id: little, serial: 1, value: false })
					expect(browser.state().littleArcs[0]?.prompt).toBeNull()
					// Escape in the page dismisses the prompt, as in a tab.
					memory.emit({ ...asking, id: little, serial: 2, source: "https://elsewhere.example" })
					yield* until(() => browser.state().littleArcs[0]?.prompt != null)
					memory.emit({ _tag: "KeyDown", id: little, key: "Escape" })
					yield* until(() => answers().length === 2)
					expect(answers()[1]).toEqual({ op: "permission", id: little, serial: 2, value: false })
					// A page that crashed is not given what it asked. (The dismissed ask is refused without asking.)
					memory.emit({
						...asking,
						id: little,
						serial: 3,
						permissions: ["Location"],
						source: "https://elsewhere.example",
					})
					yield* until(() => browser.state().littleArcs[0]?.prompt != null)
					memory.emit({ _tag: "Crash", id: little })
					yield* until(() => answers().length === 3)
					expect(answers()[2]).toEqual({ op: "permission", id: little, serial: 3, value: false })
					expect(browser.state().littleArcs[0]?.prompt).toBeNull()
				}),
			{ desktop: { prefersReducedMotion: () => true } },
		))

	it("refuses the location to a site set to Block without asking, and a page that is gone", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const { page } = yield* loadedTab(browser, "https://map.example/")
				browser.run(
					ShellCommand.cases.SetSitePermission.make({ permission: "Location", setting: "Block" }),
				)
				const answers = () => memory.commands.filter((each) => each.op === "permission")
				const asking = {
					_tag: "Permission",
					permissions: ["Location"],
					source: "https://map.example",
					mainFrame: true,
				} as const
				memory.emit({ ...asking, id: page.id, serial: 1 })
				yield* until(() => answers().length === 1)
				expect(answers()[0]).toEqual({ op: "permission", id: page.id, serial: 1, value: false })
				expect(browser.state().prompt).toBeNull()
				memory.emit({ ...asking, id: 9999, serial: 2 })
				expect(answers()[1]).toEqual({ op: "permission", id: 9999, serial: 2, value: false })
			}),
		))

	it("allows an inspector for UI only, without giving pages developer tools", () =>
		withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					yield* loadedTab(browser, "https://a.example/")
					const main = memory.commands
						.filter((cmd) => cmd.op === "createUi")
						.find((cmd) => cmd.role === "main")!
					expect(actionAvailable("OpenDevTools", browser.state())).toBe(false)
					expect(actionAvailable("OpenUiDevTools", browser.state())).toBe(true)
					browser.runUserAction("OpenUiDevTools", "Menu")
					expect(memory.commands.findLast((cmd) => cmd.op === "devtools")).toEqual({
						op: "devtools",
						id: main.id,
					})
				}),
			{ uiDevTools: true },
		))

	it("blocks unsupported page actions in Peek and Little Arc and leaves app icon preferences alone", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const id = browser.openTab("https://a.example/", true, "Pinned")
				const page = browser.contentsOf(id)!
				yield* until(() => page.url() === "https://a.example/")
				browser.run({ _tag: "SetAppIcon", icon: "Gold" })
				expect(browser.state().appIcon).toBe("Default")
				memory.emit({
					_tag: "Open",
					id: page.id,
					url: "https://b.example/",
					disposition: "ForegroundTab",
				})
				yield* until(() => browser.state().peek !== null)
				browser.runUserAction("OpenDevTools", "Menu")
				browser.run({ _tag: "CloseOverlay" })
				const main = memory.commands.find((cmd) => cmd.op === "window")!
				memory.emit({ _tag: "Shortcut", id: main.id, key: "⌃⌥⌘N" })
				const little = memory.commands
					.filter((cmd) => cmd.op === "window")
					.find((cmd) => cmd.role === "little")!
				memory.emit({ _tag: "Key", id: little.id, active: true })
				browser.runAgentAction("OpenDevTools")
				browser.run({ _tag: "RunAction", id: "OpenDevTools" })
				expect(memory.commands.filter((cmd) => cmd.op === "devtools")).toEqual([])
			}),
		))

	it("opens the page's inspector where its host has one", () =>
		withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					const { page } = yield* loadedTab(browser, "https://a.example/")
					const state = browser.state()
					expect(state.unsupported).not.toContain("DevTools")
					expect(state.unsupported).toContain("WebNotifications")
					browser.runUserAction("OpenDevTools", "Ui")
					expect(memory.commands.findLast((each) => each.op === "devtools")).toEqual({
						op: "devtools",
						id: page.id,
					})
				}),
			{ features: ["DevTools"] },
		))

	it("hears the window go to the Dock and the app stop being the active one", () =>
		withBrowser((browser, memory, _engine, _root, desktop) =>
			Effect.gen(function* () {
				const windowId = memory.commands.find((each) => each.op === "window")?.id
				if (windowId === undefined) return expect(windowId).toBeDefined()
				const resigned = yield* Effect.forkChild(Stream.runHead(desktop.resigned))
				yield* Effect.yieldNow
				expect(browser.window.isMinimized()).toBe(false)
				memory.emit({ _tag: "Minimized", id: windowId, value: true })
				expect(browser.window.isMinimized()).toBe(true)
				memory.emit({ _tag: "Resigned", id: 0 })
				yield* Fiber.join(resigned)
				memory.emit({ _tag: "Minimized", id: windowId, value: false })
				expect(browser.window.isMinimized()).toBe(false)
			}),
		))

	it("counts a search's matches where the host did, and ends the search in the page", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				const { page } = yield* loadedTab(browser, "https://a.example/")
				browser.runUserAction("FindInPage", "Ui")
				browser.run(ShellCommand.cases.FindInPage.make({ text: "bark", forward: true }))
				const sent = memory.commands.findLast((each) => each.op === "find")
				if (sent?.op !== "find") return expect(sent).toBeDefined()
				memory.emit({
					_tag: "Found",
					id: page.id,
					request: sent.request,
					found: true,
					matches: 7,
					active: 2,
				})
				yield* until(() => {
					const { overlay } = browser.state()
					return overlay?._tag === "Find" && overlay.searched
				})
				const overlay = browser.state().overlay
				expect(overlay).toMatchObject({ _tag: "Find", matches: 7, active: 2 })
				expect(overlay).not.toHaveProperty("uncounted")
				browser.run(ShellCommand.cases.FindInPage.make({ text: "", forward: true }))
				expect(memory.commands.at(-1)).toEqual({ op: "stopFind", id: page.id, clear: true })
				browser.run(ShellCommand.cases.FindInPage.make({ text: "bark", forward: true }))
				browser.run(ShellCommand.cases.CloseOverlay.make({}))
				expect(memory.commands.findLast((each) => each.op === "stopFind")).toEqual({
					op: "stopFind",
					id: page.id,
					clear: false,
				})
			}),
		))

	it("hears a page that plays, and mutes it", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				expect(browser.state().unsupported).not.toContain("Sound")
				const { id, page } = yield* loadedTab(browser, "https://a.example/")
				const tab = () => browser.state().tabs.find((each) => each.id === id)
				expect(tab()).toMatchObject({ audible: false, muted: false })
				memory.emit({ _tag: "Audio", id: page.id, audible: true })
				yield* until(() => tab()?.audible === true)
				expect(page.isAudible()).toBe(true)
				browser.run(ShellCommand.cases.ToggleTabMuted.make({ id }))
				expect(memory.commands.at(-1)).toEqual({ op: "mute", id: page.id, value: true })
				expect(tab()?.muted).toBe(true)
				memory.emit({ _tag: "Audio", id: page.id, audible: false })
				yield* until(() => tab()?.audible === false)
				// A page whose process went plays nothing.
				memory.emit({ _tag: "Audio", id: page.id, audible: true })
				memory.emit({ _tag: "Crash", id: page.id })
				expect(page.isAudible()).toBe(false)
			}),
		))

	it("draws a site dark in each of its tabs and keeps it so, on an engine that can", () => {
		/** What the host last told `page` of being drawn dark, and how often it has been told. */
		const told = (memory: ReturnType<typeof memoryEngine>, page: Page) =>
			memory.commands.filter((each) => each.op === "autoDark" && each.id === Number(page.id))
		const darkness = (memory: ReturnType<typeof memoryEngine>, page: Page) => told(memory, page).at(-1)
		const site = (browser: Browser["Service"]) => browser.state().site?.darkMode
		/** What `page` was first told of being drawn dark, so long as that came before it was sent anywhere. */
		const toldFirst = (memory: ReturnType<typeof memoryEngine>, page: Page) => {
			const at = (op: string) =>
				memory.commands.findIndex((each) => each.op === op && each.id === Number(page.id))
			return at("autoDark") !== -1 && at("autoDark") < at("navigate")
				? told(memory, page)[0]
				: undefined
		}
		return withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					const first = yield* loadedTab(browser, "https://reader.example/one")
					expect(darkness(memory, first.page)).toMatchObject({ value: false })
					const other = yield* loadedTab(browser, "https://other.example/")
					// www. is the same site; the tab in front is the one the site controls are for.
					const second = yield* loadedTab(browser, "https://www.reader.example/two")
					expect(site(browser)).toBe(false)
					browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
					expect(site(browser)).toBe(true)
					// Every tab of the site at once, and no other site's.
					expect(darkness(memory, second.page)).toMatchObject({ value: true })
					expect(darkness(memory, first.page)).toMatchObject({ value: true })
					expect(darkness(memory, other.page)).toMatchObject({ value: false })
					// A new tab on the site is dark from its first frame: told before it is sent there.
					const third = browser.contentsOf(
						browser.openTab("https://reader.example/new", true, "Today"),
					)!
					expect(toldFirst(memory, third)).toMatchObject({ value: true })
					// A dark tab that goes to another site is drawn as that site draws itself.
					memory.emit({ _tag: "Commit", id: first.page.id, url: "https://other.example/more" })
					yield* until(() => {
						const last = darkness(memory, first.page)
						return last !== undefined && "value" in last && last.value === false
					})
					// A page whose renderer crashed is told again as it loads anew.
					const before = told(memory, second.page).length
					memory.emit({ _tag: "Crash", id: second.page.id })
					memory.emit({ _tag: "Commit", id: second.page.id, url: "https://www.reader.example/two" })
					yield* until(() => told(memory, second.page).length > before)
					expect(darkness(memory, second.page)).toMatchObject({ value: true })
				}),
			{
				features: ["AutoDarkMode"],
				afterRestart: (browser, memory) =>
					Effect.gen(function* () {
						// A tab kept from before wakes dark, told before its page is sent anywhere.
						const kept = browser
							.state()
							.tabs.find((tab) => tab.url === "https://www.reader.example/two")!
						browser.select(kept.id)
						const woken = browser.contentsOf(kept.id)!
						yield* until(() =>
							memory.commands.some(
								(each) => each.op === "navigate" && each.id === Number(woken.id),
							),
						)
						expect(toldFirst(memory, woken)).toMatchObject({ value: true })
						const again = yield* loadedTab(browser, "https://reader.example/three")
						expect(darkness(memory, again.page)).toMatchObject({ value: true })
						expect(site(browser)).toBe(true)
						browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
						expect(darkness(memory, again.page)).toMatchObject({ value: false })
						expect(site(browser)).toBe(false)
					}),
			},
		)
	})

	it("draws a site dark in its Peek and its Little Arcs too", () =>
		withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					/** How often the host told the page with engine id `id` of being drawn dark, and what last. */
					const told = (id: number) =>
						memory.commands.filter((each) => each.op === "autoDark" && each.id === id).length
					const darkness = (id: number) =>
						memory.commands.findLast((each) => each.op === "autoDark" && each.id === id)
					const created = () => memory.commands.findLast((each) => each.op === "create")!.id
					/** Whether the page with engine id `id` was first sent `first` before it was first sent `then`. */
					const before = (id: number, first: string, then: string) => {
						const at = (op: string) =>
							memory.commands.findIndex((each) => each.op === op && each.id === id)
						return at(first) !== -1 && at(first) < at(then)
					}
					yield* loadedTab(browser, "https://reader.example/")
					browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
					// A pinned tab's link to another site opens in Peek, drawn as its site is kept.
					const pinned = browser.contentsOf(browser.openTab("https://a.example/", true, "Pinned"))!
					yield* until(() => pinned.url() === "https://a.example/")
					memory.emit({
						_tag: "Open",
						id: pinned.id,
						url: "https://reader.example/peeked",
						disposition: "ForegroundTab",
					})
					yield* until(() => browser.state().peek !== null)
					const peeked = created()
					// Told before its load starts, so its first frame is dark.
					expect(darkness(peeked)).toMatchObject({ value: true })
					expect(before(peeked, "autoDark", "navigate")).toBe(true)
					yield* until(() => browser.state().peek?.loading === false)
					// Peek goes to the pinned tab's site, which is not dark.
					const sent = told(peeked)
					memory.emit({ _tag: "Commit", id: peeked, url: "https://a.example/more" })
					yield* until(() => told(peeked) > sent)
					expect(darkness(peeked)).toMatchObject({ value: false })
					// A Little Arc opens on the page in front.
					const main = memory.commands.find((each) => each.op === "window")!
					memory.emit({ _tag: "Shortcut", id: main.id, key: "⌃⌥⌘N" })
					yield* until(() => browser.state().littleArcs.length === 1)
					const little = created()
					expect(darkness(little)).toMatchObject({ value: false })
					expect(before(little, "autoDark", "navigate")).toBe(true)
					yield* until(() => browser.state().littleArcs[0]?.loading === false)
					// Turned on for the site in front, its tab, Peek and Little Arc are told at once.
					browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
					expect(darkness(Number(pinned.id))).toMatchObject({ value: true })
					expect(darkness(peeked)).toMatchObject({ value: true })
					expect(darkness(little)).toMatchObject({ value: true })
				}),
			{ features: ["AutoDarkMode"] },
		))

	it("draws a site set to Auto dark only in Dark appearance, unless Settings says not, and one set to Dark or Light as it is set", () => {
		const system = systemAppearance()
		system.report("Light")
		const darkness = (memory: ReturnType<typeof memoryEngine>, page: Page) =>
			memory.commands.filter((each) => each.op === "autoDark" && each.id === Number(page.id)).at(-1)
		/** Waits until the host was last told `dark` of `page`. */
		const toldOf = (memory: ReturnType<typeof memoryEngine>, page: Page, dark: boolean) =>
			until(() => {
				const last = darkness(memory, page)
				return last !== undefined && "value" in last && last.value === dark
			})
		const site = (browser: Browser["Service"]) => browser.state().site
		return withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					const other = yield* loadedTab(browser, "https://other.example/")
					const reader = yield* loadedTab(browser, "https://reader.example/")
					expect(site(browser)).toMatchObject({ darkMode: false, darkModeSetting: "Auto" })
					expect(browser.state().darkenInDarkAppearance).toBe(true)
					// The system goes dark: every site set to Auto with it.
					system.report("Dark")
					yield* toldOf(memory, reader.page, true)
					yield* toldOf(memory, other.page, true)
					expect(site(browser)).toMatchObject({ darkMode: true, darkModeSetting: "Auto" })
					// Settings ▸ Appearance turns that off, and on again.
					browser.run(ShellCommand.cases.SetDarkenInDarkAppearance.make({ enabled: false }))
					expect(browser.state().darkenInDarkAppearance).toBe(false)
					yield* toldOf(memory, reader.page, false)
					yield* toldOf(memory, other.page, false)
					browser.run(ShellCommand.cases.SetDarkenInDarkAppearance.make({ enabled: true }))
					yield* toldOf(memory, reader.page, true)
					// The row: from Auto (dark now) to Light, to Dark, and back to Auto.
					browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
					expect(site(browser)).toMatchObject({ darkMode: false, darkModeSetting: "Light" })
					yield* toldOf(memory, reader.page, false)
					expect(darkness(memory, other.page)).toMatchObject({ value: true })
					browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
					expect(site(browser)).toMatchObject({ darkMode: true, darkModeSetting: "Dark" })
					browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
					expect(site(browser)).toMatchObject({ darkMode: true, darkModeSetting: "Auto" })
					browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
					browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
					expect(site(browser)).toMatchObject({ darkModeSetting: "Dark" })
					// A site set to Dark stays dark in Light appearance; one set to Auto does not.
					system.report("Light")
					yield* toldOf(memory, other.page, false)
					expect(darkness(memory, reader.page)).toMatchObject({ value: true })
					expect(site(browser)).toMatchObject({ darkMode: true, darkModeSetting: "Dark" })
					// From Auto in Light appearance, the row goes to Dark first.
					browser.select(other.id)
					browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
					expect(site(browser)).toMatchObject({ darkMode: true, darkModeSetting: "Dark" })
					browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
					expect(site(browser)).toMatchObject({ darkMode: false, darkModeSetting: "Light" })
					// A site set to Light stays light in Dark appearance.
					system.report("Dark")
					yield* until(() => browser.state().site?.darkMode === false)
					expect(darkness(memory, other.page)).toMatchObject({ value: false })
					browser.run(ShellCommand.cases.SetDarkenInDarkAppearance.make({ enabled: false }))
				}),
			{
				features: ["AutoDarkMode"],
				desktop: { appearance: system.current, appearanceChanges: system.changes },
				afterRestart: (browser, memory) =>
					Effect.gen(function* () {
						// The switch and both sites' settings are kept.
						expect(browser.state().darkenInDarkAppearance).toBe(false)
						const reader = yield* loadedTab(browser, "https://reader.example/again")
						expect(site(browser)).toMatchObject({ darkMode: true, darkModeSetting: "Dark" })
						expect(darkness(memory, reader.page)).toMatchObject({ value: true })
						const other = yield* loadedTab(browser, "https://other.example/again")
						expect(site(browser)).toMatchObject({ darkMode: false, darkModeSetting: "Light" })
						expect(darkness(memory, other.page)).toMatchObject({ value: false })
					}),
			},
		)
	})

	it("draws Peek and a Little Arc of a site set to Auto dark as the system goes dark, and light again", () => {
		const system = systemAppearance()
		system.report("Light")
		return withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					const darkness = (id: number) =>
						memory.commands.findLast((each) => each.op === "autoDark" && each.id === id)
					const toldOf = (id: number, dark: boolean) =>
						until(() => {
							const last = darkness(id)
							return last !== undefined && "value" in last && last.value === dark
						})
					const created = () => memory.commands.findLast((each) => each.op === "create")!.id
					const pinned = browser.contentsOf(browser.openTab("https://a.example/", true, "Pinned"))!
					yield* until(() => pinned.url() === "https://a.example/")
					memory.emit({
						_tag: "Open",
						id: pinned.id,
						url: "https://reader.example/peeked",
						disposition: "ForegroundTab",
					})
					yield* until(() => browser.state().peek?.loading === false)
					const peeked = created()
					const main = memory.commands.find((each) => each.op === "window")!
					memory.emit({ _tag: "Shortcut", id: main.id, key: "⌃⌥⌘N" })
					yield* until(() => browser.state().littleArcs[0]?.loading === false)
					const little = created()
					expect(darkness(peeked)).toMatchObject({ value: false })
					expect(darkness(little)).toMatchObject({ value: false })
					system.report("Dark")
					yield* toldOf(peeked, true)
					yield* toldOf(little, true)
					system.report("Light")
					yield* toldOf(peeked, false)
					yield* toldOf(little, false)
				}),
			{
				features: ["AutoDarkMode"],
				desktop: { appearance: system.current, appearanceChanges: system.changes },
			},
		)
	})

	it("restores tabs of a site set to Auto only once the window has said how the system looks", () => {
		let system = systemAppearance()
		system.report("Light")
		return withBrowser(
			(browser) =>
				Effect.gen(function* () {
					yield* loadedTab(browser, "https://reader.example/")
					// The next run's window has not reported yet, and will say Dark.
					system = systemAppearance()
				}),
			{
				features: ["AutoDarkMode"],
				desktop: {
					appearance: () => system.current(),
					appearanceChanges: Stream.suspend(() => system.changes),
					appearanceKnown: Effect.suspend(() => {
						setTimeout(() => system.report("Dark"), 20)
						return system.known
					}),
				},
				afterRestart: (browser, memory) =>
					Effect.gen(function* () {
						const kept = browser
							.state()
							.tabs.find((tab) => tab.url === "https://reader.example/")!
						browser.select(kept.id)
						const woken = browser.contentsOf(kept.id)!
						yield* until(() =>
							memory.commands.some(
								(each) => each.op === "navigate" && each.id === Number(woken.id),
							),
						)
						// The first it is told, before it is sent anywhere, is the system's Dark.
						const first = memory.commands.find(
							(each) => each.op === "autoDark" && each.id === Number(woken.id),
						)
						expect(first).toMatchObject({ value: true })
					}),
			},
		)
	})

	it("offers no dark mode on an engine that cannot draw a page dark", () =>
		withBrowser((browser, memory) =>
			Effect.gen(function* () {
				yield* loadedTab(browser, "https://reader.example/")
				expect(browser.state().site?.darkMode).toBeNull()
				browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
				expect(memory.commands.some((each) => each.op === "autoDark")).toBe(false)
			}),
		))

	it("offers no dark mode for a page that is no site's", () =>
		withBrowser(
			(browser, memory) =>
				Effect.gen(function* () {
					const { page } = yield* loadedTab(browser, "https://reader.example/")
					memory.emit({ _tag: "Commit", id: page.id, url: "file:///Users/someone/notes.html" })
					yield* until(() => page.url().startsWith("file:"))
					expect(browser.state().site?.darkMode).toBeNull()
					browser.run(ShellCommand.cases.ToggleSiteDarkMode.make({}))
					const told = memory.commands.filter((each) => each.op === "autoDark")
					expect(told.length).toBeGreaterThan(0)
					expect(told.every((each) => "value" in each && each.value === false)).toBe(true)
				}),
			{ features: ["AutoDarkMode"] },
		))

	it("opens a link chosen in the page's menu beside its tab, or in a Little Arc", () =>
		withBrowser((browser) =>
			Effect.gen(function* () {
				const first = yield* loadedTab(browser, "https://a.example/")
				const second = yield* loadedTab(browser, "https://b.example/")
				const little: Array<string> = []
				const open = openMenuLink(browser, (url) => little.push(url))
				// The menu was the first tab's, which is not the one in front.
				open("split", first.page.id, "https://a.example/beside")
				const beside = browser.state().tabs.find((tab) => tab.url === "https://a.example/beside")
				expect(beside).toBeDefined()
				expect(browser.state().splits.find((split) => split.tabs.includes(first.id))?.tabs).toEqual([
					first.id,
					beside?.id,
				])
				expect(browser.state().splits.some((split) => split.tabs.includes(second.id))).toBe(false)
				open("little", first.page.id, "https://a.example/small")
				expect(little).toEqual(["https://a.example/small"])
				// A page of no tab's (Peek's, a Little Arc's) has nothing to split: its link is a tab.
				open("split", 9999, "https://c.example/")
				const tab = browser.state().tabs.find((each) => each.url === "https://c.example/")
				expect(tab).toBeDefined()
				expect(browser.state().splits.some((split) => split.tabs.includes(tab!.id))).toBe(false)
				// Only the web is opened for a page: not a file, a script, or an address with a password in it.
				const count = browser.state().tabs.length
				for (const address of ["file:///etc/hosts", "javascript:alert(1)", "https://a:b@c.example/"])
					for (const place of ["split", "little"] as const) open(place, first.page.id, address)
				expect(browser.state().tabs).toHaveLength(count)
				expect(little).toHaveLength(1)
			}),
		))
})
