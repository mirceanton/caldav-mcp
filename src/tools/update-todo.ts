import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AccessLevel } from "../access.js";
import { refuseAttendees } from "../access.js";
import type { Accounts } from "../accounts.js";
import { calendarUrlSchema } from "./calendar-url-schema.js";
import { todosByUid } from "./find-by-uid.js";
import { isoDateTime, nullableTaskDate } from "./iso-datetime.js";
import type { RecurrenceRuleInput } from "./recurrence-rule.js";
import { recurrenceRuleSchema } from "./recurrence-rule.js";
import {
	addReminder,
	applyTodoChange,
	hasTodoAttendees,
	parseTodoDoc,
	putTodo,
	setStatus,
	touch,
} from "./todo-ics.js";
import type { TodoStatus } from "./todo-status.js";
import { todoStatusSchema } from "./todo-status.js";

interface UpdateTodoInput {
	calendarUrl: string;
	description?: string | undefined;
	due?: string | null | undefined;
	location?: string | undefined;
	recurrenceRule?: RecurrenceRuleInput | null | undefined;
	reminderAt?: string | null | undefined;
	start?: string | null | undefined;
	status?: TodoStatus | undefined;
	summary?: string | undefined;
	uid: string;
}

// `.nullable()` wraps the schema, so the description is set again on the
// wrapper for clients and the generated docs to see it.
const reminderAtSchema = isoDateTime(
	"When the user's devices should notify about the task: a clock time, not an offset from the due date. For \"an hour before it's due\", pass the due time minus one hour. Replaces all existing reminders; `null` removes them; omit to keep them"
);

export const updateTodoDefinition = {
	annotations: {
		destructiveHint: true,
		idempotentHint: true,
		openWorldHint: false,
		readOnlyHint: false,
	},
	description:
		"Changes an existing task (VTODO); only the fields provided change. Use it to rename or reschedule a task, set, change or end its repetition, set or remove its reminder, or reopen it; to mark a task done use complete_todo, and to remove it use delete_todo. Returns the task's `uid`. `reminderAt` replaces the task's reminders with one at that time, `null` removes all of them, and omitting it keeps them. On a repeating task (`recurring: true` in list_todos) a change applies to the whole series.",
	inputSchema: {
		calendarUrl: calendarUrlSchema,
		description: z.string().optional(),
		due: nullableTaskDate("New due date; null removes it"),
		location: z.string().optional(),
		recurrenceRule: recurrenceRuleSchema
			.nullable()
			.optional()
			.describe(
				"Makes the task repeat from its due (or start) date on. `freq` is required. Replaces the stored rule; null ends the repetition."
			),
		reminderAt: reminderAtSchema
			.nullable()
			.optional()
			.describe(reminderAtSchema.description ?? ""),
		start: nullableTaskDate("New start date; null removes it"),
		status: todoStatusSchema.optional(),
		summary: z.string().optional(),
		uid: z
			.string()
			.describe("Unique identifier of the todo to update (from list_todos)"),
	},
	name: "update_todo",
	returns: "The unique ID of the updated todo",
} as const;

export function registerUpdateTodo(
	accounts: Accounts,
	server: McpServer,
	access: AccessLevel = "everything"
) {
	server.registerTool(
		updateTodoDefinition.name,
		{
			description: updateTodoDefinition.description,
			inputSchema: z.object(updateTodoDefinition.inputSchema),
			annotations: updateTodoDefinition.annotations,
		},
		async (args: UpdateTodoInput) => {
			const {
				uid,
				summary,
				due,
				start,
				description,
				location,
				reminderAt,
				status,
			} = args;
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);

			const [todo] = await todosByUid(client, calendarUrl, uid);
			if (!todo?.ics) {
				throw new Error(`Todo not found: ${uid}`);
			}
			const doc = parseTodoDoc(todo.ics, uid);
			refuseAttendees(access, hasTodoAttendees(doc), "the task has attendees");
			const { master } = doc;
			if (status === "COMPLETED" && master.hasProperty("rrule")) {
				throw new Error(
					"Use complete_todo to complete a repeating task: it moves on to its next date. To end the series, pass recurrenceRule null first. Nothing was changed."
				);
			}
			applyTodoChange(master, {
				description,
				due,
				location,
				recurrenceRule: args.recurrenceRule,
				start,
				summary,
			});
			if (status !== undefined) {
				setStatus(master, status);
			}
			if (reminderAt !== undefined) {
				addReminder(
					master,
					reminderAt,
					String(master.getFirstPropertyValue("summary") ?? "Reminder")
				);
			}
			touch(master);
			await putTodo(client, todo.href, doc.root.toString(), todo.etag);

			return {
				content: [{ text: uid, type: "text" as const }],
			};
		}
	);
}
