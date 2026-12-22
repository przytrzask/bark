/**
 * ⌘Z after closing tabs from the sidebar, as Arc's: each close, of one tab or several, is one step, and ⌘Z
 * takes back the profile's last one. The keys are Bark's from a close in the sidebar until a press into a
 * page, and the page's own undo still comes first there.
 */
import type { TabId } from "@bark/protocol"
import type { Profile } from "../browser-model.ts"

type Closed = Profile["closed"][number]
type Step = Array<Closed>

export const makeSidebarUndo = () => {
	/** The tabs about to close from the sidebar, each with its step: a page may have its say first. */
	const closing = new Map<TabId, Step>()
	const steps = new WeakMap<Profile, Array<Step>>()
	let inSidebar = false

	/** The profile's steps with a tab still to bring back: ⇧⌘T may have taken one, or the stack dropped it. */
	const left = (owner: Profile): Array<Step> => {
		const kept = (steps.get(owner) ?? []).filter((step) =>
			step.some((closed) => owner.closed.includes(closed)),
		)
		steps.set(owner, kept)
		return kept
	}

	return {
		/** `ids` are closing from the sidebar, as one step. */
		expect: (ids: ReadonlyArray<TabId>) => {
			const step: Step = []
			for (const id of ids) closing.set(id, step)
		},
		/** The tab stayed after all. */
		forget: (id: TabId) => {
			closing.delete(id)
		},
		/** A tab closed, remembered as `closed`. */
		closed: (owner: Profile, id: TabId, closed: Closed) => {
			const step = closing.get(id)
			if (step === undefined) return
			closing.delete(id)
			if (step.push(closed) === 1) steps.set(owner, [...left(owner), step])
			inSidebar = true
		},
		/** The keyboard is meant for somewhere else now. */
		leave: () => {
			inSidebar = false
		},
		armed: (owner: Profile) => inSidebar && left(owner).length > 0,
		/** The last step's tabs still closed, the last closed first, which is the order that keeps their places. */
		take: (owner: Profile): ReadonlyArray<Closed> => {
			const step = left(owner).pop()
			return step === undefined
				? []
				: step.filter((closed) => owner.closed.includes(closed)).toReversed()
		},
	}
}
