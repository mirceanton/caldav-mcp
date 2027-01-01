import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Accounts } from "../accounts.js";
import { hrefFor } from "./caldav-href.js";
import { calendarUrlSchema } from "./calendar-url-schema.js";
import { isoDateTime, taskDate } from "./iso-datetime.js";
import type { RecurrenceRuleInput } from "./recurrence-rule.js";
import { createRecurrenceRuleSchema } from "./recurrence-rule.js";
import {
	addReminder,
	applyTodoChange,
	newTodoDoc,
	putTodo,
	setStatus,
	touch,
} from "./todo-ics.js";
import type { TodoStatus } from "./todo-status.js";
import { todoStatusSchema } from "./todo-status.js";

interface CreateTodoInput {
	calendarUrl: string;
	description?: string | undefined;
	due?: string | undefined;
	location?: string | undefined;
	recurrenceRule?: RecurrenceRuleInput | undefined;
	reminderAt?: string | undefined;
	start?: string | undefined;
	status?: TodoStatus | undefined;
	summary: string;
}

export const createTodoDefinition = {
	annotations: {
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: false,
		readOnlyHint: false,
	},
	description:
		'Creates a task (VTODO) in one calendar. Use it for something to do, with or without a deadline, and whenever the user asks to be reminded to do something ("remind me to call the plumber on Friday at 9"); for a meeting or appointment that blocks time use create_event instead. Returns the new task\'s `uid`. Only `summary` is required; a task may have no dates. Use `due` for a deadline and `start` for when work should begin. Use `reminderAt` when the user wants to be reminded ("remind me tomorrow at 9"); a task without it gets no reminder.',
	inputSchema: {
		calendarUrl: calendarUrlSchema,
		description: z.string().optional(),
		due: taskDate("When it is due").optional(),
		location: z.string().optional(),
		recurrenceRule: createRecurrenceRuleSchema
			.optional()
			.describe(
				"Makes the task repeat from its due (or start) date on. `freq` is required."
			),
		reminderAt: isoDateTime(
			"When the user's devices should notify about the task: a clock time, not an offset from the due date. For \"an hour before it's due\", pass the due time minus one hour"
		).optional(),
		start: taskDate("When work should begin").optional(),
		status: todoStatusSchema
			.optional()
			.describe("Defaults to NEEDS-ACTION when omitted"),
		summary: z.string(),
	},
	name: "create_todo",
	returns: "The unique ID of the created todo",
} as const;

export function registerCreateTodo(accounts: Accounts, server: McpServer) {
	server.registerTool(
		createTodoDefinition.name,
		{
			description: createTodoDefinition.description,
			inputSchema: z.object(createTodoDefinition.inputSchema),
			annotations: createTodoDefinition.annotations,
		},
		async (args: CreateTodoInput) => {
			const { summary, due, start, description, location, reminderAt, status } =
				args;
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);
			const uid = randomUUID();
			const doc = newTodoDoc(uid);
			applyTodoChange(doc.master, {
				description,
				due,
				location,
				recurrenceRule: args.recurrenceRule,
				start,
				summary,
			});
			setStatus(doc.master, status ?? "NEEDS-ACTION");
			if (reminderAt !== undefined) {
				addReminder(doc.master, reminderAt, summary);
			}
			touch(doc.master);
			await putTodo(client, hrefFor(calendarUrl, uid), doc.root.toString());

			return {
				content: [{ text: uid, type: "text" as const }],
			};
		}
	);
}
