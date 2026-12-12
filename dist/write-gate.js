import { approvers, pageIsParent, writeRight } from "./write-permissions.js";
/** A page session without operator.write or operator.admin. */
export const VIEW_ONLY = "This page is view-only for you, so I didn't change anything.";
/** `writes: "off"` in the plugin config. */
export const WRITES_OFF = "Calendar changes are turned off right now, so I didn't change anything.";
/** gog's Google grant can't write to Calendar. */
export const READ_ONLY = "I can only read the calendars right now, so I didn't change anything.";
/**
 * The checks every calendar write passes before gog runs, in order:
 * 0. a page session that isn't a parent is view-only. The host already refuses
 *    operator.read before a write action runs; this is the wall behind it.
 * 1. `writes: "off"` refuses everything.
 * 2. a read-only gog grant refuses everything; `unknown` lets the write through.
 * 3. the permission table, and `writes: "confirm"` sends what the agent proposes for approval.
 *    A parent's Save on the page skips confirm: the signed-in click is the approval.
 * A `table` decision from the before_tool_call hook replaces step 3, so an approved write
 * isn't sent for approval again; steps 0-2 always run.
 */
export function gateWrite(input) {
    if (input.requester.from === "voice")
        return { decision: "refused", message: READ_ONLY };
    if (input.requester.from === "page" && !pageIsParent(input.requester))
        return { decision: "refused", message: VIEW_ONLY };
    if (input.writes === "off")
        return { decision: "refused", message: WRITES_OFF };
    if (input.grant === "read-only")
        return { decision: "refused", message: READ_ONLY };
    if (input.table !== undefined)
        return { decision: "write" };
    for (const calendar of input.destination ? [input.calendar, input.destination] : [input.calendar]) {
        const right = writeRight(input.members, input.requester, calendar);
        if (right.right === "needs-approval")
            return { decision: "needs-approval", approvers: right.approvers };
    }
    if (input.writes === "confirm" && input.requester.from !== "page")
        return { decision: "needs-approval", approvers: approvers(input.members) };
    return { decision: "write" };
}
