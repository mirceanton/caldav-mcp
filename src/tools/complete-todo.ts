import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AccessLevel } from "../access.js";
import { refuseAttendees } from "../access.js";
import type { Accounts } from "../accounts.js";
import { hrefFor } from "./caldav-href.js";
import { calendarUrlSchema } from "./calendar-url-schema.js";
import { todosByUid } from "./find-by-uid.js";
import {
	completeTodo,
	currentOccurrence,
	hasTodoAttendees,
	parseTodoDoc,
	putTodo,
	showTime,
} from "./todo-ics.js";

interface CompleteTodoInput {
	calendarUrl: string;
	uid: string;
}

export const completeTodoDefinition = {
	annotations: {
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: false,
		readOnlyHint: false,
	},
	description:
		"Marks a task (VTODO) as done: sets its status to COMPLETED and records when it was completed. Use it when the user finished, ticked off or checked off a task; the task stays in the calendar as done. A repeating task moves on to its next date, and the finished occurrence is kept as a separate completed task. To remove a task the user no longer wants use delete_todo, and to reopen one use update_todo. Returns the task's `uid`, and for a repeating task also its next date. Call it once per finished occurrence: on a repeating task a second call completes the next date too. A task that does not repeat and is already completed keeps its first completion time.",
	inputSchema: {
		calendarUrl: calendarUrlSchema,
		uid: z
			.string()
			.describe("Unique identifier of the todo to complete (from list_todos)"),
	},
	name: "complete_todo",
	returns: "The unique ID of the completed todo",
} as const;

export function registerCompleteTodo(
	accounts: Accounts,
	server: McpServer,
	access: AccessLevel = "everything"
) {
	server.registerTool(
		completeTodoDefinition.name,
		{
			description: completeTodoDefinition.description,
			inputSchema: z.object(completeTodoDefinition.inputSchema),
			annotations: completeTodoDefinition.annotations,
		},
		async (args: CompleteTodoInput) => {
			const { uid } = args;
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);
			const [todo] = await todosByUid(client, calendarUrl, uid);
			if (!todo?.ics) {
				throw new Error(`Todo not found: ${uid}`);
			}
			const doc = parseTodoDoc(todo.ics, uid);
			refuseAttendees(access, hasTodoAttendees(doc), "the task has attendees");
			if (doc.master.getFirstPropertyValue("status") === "COMPLETED") {
				return { content: [{ text: uid, type: "text" as const }] };
			}
			const result = completeTodo(doc);
			if (result.kind === "advanced") {
				// The record of what was done first: if the second write fails, the
				// task is still open rather than silently skipped.
				await putTodo(
					client,
					hrefFor(calendarUrl, result.copyUid),
					result.copy
				);
			}
			await putTodo(client, todo.href, doc.root.toString(), todo.etag);
			const shown = currentOccurrence(doc);
			const next = showTime(shown, "due") ?? showTime(shown, "dtstart");
			return {
				content: [
					{
						text:
							result.kind === "advanced"
								? `${uid}: this occurrence is done; the task repeats and is next due ${next}`
								: uid,
						type: "text" as const,
					},
				],
			};
		}
	);
}
