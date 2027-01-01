import { describe, expect, it } from "vitest";
import {
	alarmsOf,
	override,
	resource,
	seriesMaster,
	storedTodo,
	text,
	todoTool,
	writtenTodos,
} from "./todo-resource.test-support.js";
import { registerUpdateTodo } from "./update-todo.js";

/** Updates a task stored with `lines` and returns its one write. */
async function updated(lines: string[], args: object) {
	const tool = todoTool(registerUpdateTodo, [storedTodo("todo-123", lines)]);
	const result = await tool.handler({ uid: "todo-123", ...args });
	const [write, ...more] = tool.written();
	if (!write || more.length > 0) {
		throw new Error("expected one write");
	}
	return { client: tool.client, result, ...write };
}

/** The error an update is refused with, and how much it wrote. */
async function refusal(lines: string[], args: object) {
	const tool = todoTool(registerUpdateTodo, [storedTodo("todo-123", lines)]);
	const error = await tool
		.handler({ uid: "todo-123", ...args })
		.then(() => "no error", String);
	return { error, writes: tool.written().length };
}

describe("registerUpdateTodo", () => {
	it("updates only the provided fields and returns the uid", async () => {
		const { client, headers, result, vtodo } = await updated(
			["DESCRIPTION:keep me"],
			{ due: "2026-08-01T12:00:00.000Z", summary: "Updated" }
		);

		expect(result.content[0]?.text).toBe("todo-123");
		expect(client.getTodosByHref).toHaveBeenCalledWith("/f/tasks/", [
			"/f/tasks/todo-123.ics",
		]);
		expect(headers).toEqual({ "If-Match": '"abc123"' });
		expect(text(vtodo, "summary")).toBe("Updated");
		expect(text(vtodo, "status")).toBe("NEEDS-ACTION");
		expect(text(vtodo, "description")).toBe("keep me");
		expect(text(vtodo, "due")).toBe("2026-08-01T12:00:00Z");
	});

	it("throws when the todo is not found", async () => {
		const tool = todoTool(registerUpdateTodo);

		await expect(tool.handler({ uid: "missing" })).rejects.toThrow(
			"Todo not found: missing"
		);
		expect(tool.written()).toEqual([]);
	});

	it("preserves the existing todo intact when no mutating fields are given", async () => {
		const lines = [
			"DESCRIPTION:keep me",
			"DUE;VALUE=DATE:20260901",
			"X-APPLE-SORT-ORDER:12",
			"CATEGORIES:home,garden",
		];
		const { ics } = await updated(lines, {});

		for (const line of ["SUMMARY:Original", "STATUS:NEEDS-ACTION", ...lines]) {
			expect(ics).toContain(line);
		}
	});

	it("stamps a completed timestamp when status transitions to COMPLETED", async () => {
		const { vtodo } = await updated([], { status: "COMPLETED" });

		expect(text(vtodo, "status")).toBe("COMPLETED");
		expect(vtodo.hasProperty("completed")).toBe(true);
	});

	it("preserves the original completion time when an already-done task is re-completed", async () => {
		const { vtodo } = await updated(
			["STATUS:COMPLETED", "COMPLETED:20260102T030405Z"],
			{ status: "COMPLETED", summary: "Edited after completion" }
		);

		expect(text(vtodo, "completed")).toBe("2026-01-02T03:04:05Z");
	});

	it("clears the completed timestamp when status transitions away from COMPLETED", async () => {
		const { vtodo } = await updated(
			["STATUS:COMPLETED", "COMPLETED:20260102T030405Z"],
			{ status: "NEEDS-ACTION" }
		);

		expect(text(vtodo, "status")).toBe("NEEDS-ACTION");
		expect(vtodo.hasProperty("completed")).toBe(false);
	});

	it("refuses a task with attendees at no-send", async () => {
		const tool = todoTool(
			(accounts, server) => registerUpdateTodo(accounts, server, "no-send"),
			[storedTodo("todo-123", ["ATTENDEE:mailto:guest@example.com"])]
		);

		await expect(
			tool.handler({ summary: "x", uid: "todo-123" })
		).rejects.toThrow("the task has attendees");
		expect(tool.written()).toEqual([]);
	});

	describe("reminderAt", () => {
		const alarm = (description: string) => [
			"BEGIN:VALARM",
			"ACTION:DISPLAY",
			`DESCRIPTION:${description}`,
			"TRIGGER;VALUE=DATE-TIME:20261127T080000Z",
			"END:VALARM",
		];

		it("replaces existing alarms with one at the new time", async () => {
			const { vtodo } = await updated(alarm("Original"), {
				reminderAt: "2026-11-27T10:00:00+01:00",
				summary: "Renamed",
			});

			expect(alarmsOf(vtodo)).toEqual([
				{
					action: "DISPLAY",
					description: "Renamed",
					trigger: "TRIGGER;VALUE=DATE-TIME:20261127T090000Z",
				},
			]);
		});

		it("removes all alarms for null and keeps the task", async () => {
			const { vtodo } = await updated(alarm("Original"), { reminderAt: null });

			expect(alarmsOf(vtodo)).toEqual([]);
			expect(text(vtodo, "summary")).toBe("Original");
		});

		it.each([
			["follows a new title it repeated", "Original", "Renamed"],
			["keeps a text of its own", "Bring the keys", "Bring the keys"],
		])("%s", async (_case, before, after) => {
			const { vtodo } = await updated(alarm(before), { summary: "Renamed" });

			expect(alarmsOf(vtodo)).toEqual([
				{
					action: "DISPLAY",
					description: after,
					trigger: "TRIGGER;VALUE=DATE-TIME:20261127T080000Z",
				},
			]);
		});
	});

	describe("due and start", () => {
		it("keeps a plain date plain and removes one on null", async () => {
			const { ics, vtodo } = await updated(
				["DTSTART;VALUE=DATE:20270104", "DUE;VALUE=DATE:20270105"],
				{ due: "2027-01-07", start: null }
			);

			expect(ics).toContain("DUE;VALUE=DATE:20270107");
			expect(vtodo.hasProperty("dtstart")).toBe(false);
		});

		it("changes the due date of a whole-day series with a skipped date", async () => {
			const { ics } = await updated(
				[
					"DTSTART;VALUE=DATE:20261225",
					"DUE;VALUE=DATE:20261226",
					"RRULE:FREQ=WEEKLY",
					"EXDATE;VALUE=DATE:20270101",
				],
				{ due: "2026-12-27" }
			);

			expect(ics).toContain("DUE;VALUE=DATE:20261227");
			expect(ics).toContain("EXDATE;VALUE=DATE:20270101");
		});

		it("refuses to mix a plain date and a time", async () => {
			expect(
				await refusal(["DTSTART;VALUE=DATE:20270104"], {
					due: "2027-01-07T09:00:00Z",
				})
			).toEqual({
				error: expect.stringContaining("must both be plain dates"),
				writes: 0,
			});
		});
	});

	it("updates a task stored under a filename other than its uid", async () => {
		const tool = todoTool(
			registerUpdateTodo,
			[],
			[storedTodo("other"), storedTodo("abc@example", [], "/f/tasks/abc.ics")]
		);

		await tool.handler({ summary: "Renamed", uid: "abc@example" });

		const [write] = tool.written();
		expect(write?.href).toBe("/f/tasks/abc.ics");
		expect(text(write?.vtodo, "uid")).toBe("abc@example");
		expect(text(write?.vtodo, "summary")).toBe("Renamed");
	});
});

describe("update_todo on a recurring task", () => {
	const weekly = ["DUE;VALUE=DATE:20270104", "RRULE:FREQ=WEEKLY"];

	it("replaces the repeat rule", async () => {
		const { vtodo } = await updated(weekly, {
			recurrenceRule: { freq: "DAILY", interval: 3 },
		});

		expect(text(vtodo, "rrule")).toBe("FREQ=DAILY;INTERVAL=3");
	});

	it("ends the repetition on null, skipped dates included", async () => {
		const { vtodo } = await updated([...weekly, "EXDATE;VALUE=DATE:20270111"], {
			recurrenceRule: null,
		});

		expect(vtodo.hasProperty("rrule")).toBe(false);
		expect(vtodo.hasProperty("exdate")).toBe(false);
		expect(text(vtodo, "due")).toBe("2027-01-04");
	});

	it("points to complete_todo instead of completing the series", async () => {
		expect(await refusal(weekly, { status: "COMPLETED" })).toEqual({
			error: expect.stringContaining("Use complete_todo"),
			writes: 0,
		});
	});

	it("refuses to remove the only date a series repeats from", async () => {
		expect(await refusal(weekly, { due: null })).toEqual({
			error: expect.stringContaining("needs a due or start date"),
			writes: 0,
		});
	});

	it.each([
		["the override first", resource(override, seriesMaster)],
		["the master first", resource(seriesMaster, override)],
	])("renames the series with %s", async (_order, stored) => {
		const vtodos = await writtenTodos(registerUpdateTodo, stored, {
			summary: "Water the plants",
		});

		expect(Object.keys(vtodos).sort()).toEqual([
			"2026-12-10T09:00:00Z",
			"master",
		]);
		expect(text(vtodos.master, "summary")).toBe("Water the plants");
		expect(text(vtodos.master, "rrule")).toBe("FREQ=WEEKLY");
		const occurrence = vtodos["2026-12-10T09:00:00Z"];
		expect(text(occurrence, "summary")).toBe("Water plants (this week)");
		expect(occurrence?.hasProperty("rrule")).toBe(false);
	});

	it("updates a resource that holds only an override", async () => {
		const vtodos = await writtenTodos(registerUpdateTodo, resource(override), {
			summary: "Water the plants",
		});

		expect(text(vtodos["2026-12-10T09:00:00Z"], "summary")).toBe(
			"Water the plants"
		);
	});
});
