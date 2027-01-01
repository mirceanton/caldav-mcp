import { describe, expect, it } from "vitest";
import { registerCompleteTodo } from "./complete-todo.js";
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

describe("registerCompleteTodo", () => {
	it("sets status COMPLETED and a completed timestamp", async () => {
		const tool = todoTool(registerCompleteTodo, [storedTodo("todo-123")]);

		const result = await tool.handler({ uid: "todo-123" });

		expect(result.content[0]?.text).toBe("todo-123");
		const [write, ...more] = tool.written();
		expect(more).toEqual([]);
		expect(write?.headers).toEqual({ "If-Match": '"abc123"' });
		expect(text(write?.vtodo, "status")).toBe("COMPLETED");
		expect(write?.vtodo.hasProperty("completed")).toBe(true);
		expect(text(write?.vtodo, "summary")).toBe("Original");
	});

	it("leaves a task that is already completed as it is", async () => {
		const tool = todoTool(registerCompleteTodo, [
			storedTodo("todo-123", [
				"STATUS:COMPLETED",
				"COMPLETED:20260102T030405Z",
			]),
		]);

		const result = await tool.handler({ uid: "todo-123" });

		expect(result.content[0]?.text).toBe("todo-123");
		expect(tool.written()).toEqual([]);
	});

	it("records a new completion time for a reopened task", async () => {
		const tool = todoTool(registerCompleteTodo, [
			storedTodo("todo-123", ["COMPLETED:20260102T030405Z"]),
		]);

		await tool.handler({ uid: "todo-123" });

		const completed = text(tool.written()[0]?.vtodo, "completed");
		expect(completed).toBeDefined();
		expect(completed).not.toBe("2026-01-02T03:04:05Z");
	});

	it("throws when the todo is not found", async () => {
		const tool = todoTool(registerCompleteTodo);

		await expect(tool.handler({ uid: "missing" })).rejects.toThrow(
			"Todo not found: missing"
		);
		expect(tool.written()).toEqual([]);
	});

	it("keeps an absolute reminder", async () => {
		const tool = todoTool(registerCompleteTodo, [
			storedTodo("todo-123", [
				"BEGIN:VALARM",
				"ACTION:DISPLAY",
				"DESCRIPTION:Original",
				"TRIGGER;VALUE=DATE-TIME:20261127T080000Z",
				"END:VALARM",
			]),
		]);

		await tool.handler({ uid: "todo-123" });

		expect(alarmsOf(tool.written()[0]?.vtodo)).toEqual([
			{
				action: "DISPLAY",
				description: "Original",
				trigger: "TRIGGER;VALUE=DATE-TIME:20261127T080000Z",
			},
		]);
	});

	it("completes a task stored under a filename other than its uid", async () => {
		const tool = todoTool(
			registerCompleteTodo,
			[],
			[storedTodo("other"), storedTodo("abc@example", [], "/f/tasks/abc.ics")]
		);

		await tool.handler({ uid: "abc@example" });

		expect(tool.client.getTodosByHref).toHaveBeenCalledWith("/f/tasks/", [
			"/f/tasks/abc@example.ics",
		]);
		const [write] = tool.written();
		expect(write?.href).toBe("/f/tasks/abc.ics");
		expect(text(write?.vtodo, "uid")).toBe("abc@example");
	});

	it("does not list the calendar when the task is at its uid's href", async () => {
		const tool = todoTool(registerCompleteTodo, [storedTodo("todo-123")]);

		await tool.handler({ uid: "todo-123" });

		expect(tool.client.getTodos).not.toHaveBeenCalled();
	});

	it("refuses a task with attendees at no-send", async () => {
		const tool = todoTool(
			(accounts, server) => registerCompleteTodo(accounts, server, "no-send"),
			[storedTodo("todo-123", ["ATTENDEE:mailto:guest@example.com"])]
		);

		await expect(tool.handler({ uid: "todo-123" })).rejects.toThrow(
			"the task has attendees"
		);
		expect(tool.written()).toEqual([]);
	});
});

describe("complete_todo on a recurring task", () => {
	it.each([
		["the override first", resource(override, seriesMaster)],
		["the master first", resource(seriesMaster, override)],
	])("moves the series on with %s", async (_order, stored) => {
		const vtodos = await writtenTodos(registerCompleteTodo, stored, {});

		expect(Object.keys(vtodos).sort()).toEqual([
			"2026-12-10T09:00:00Z",
			"master",
		]);
		expect(text(vtodos.master, "status")).toBe("NEEDS-ACTION");
		expect(vtodos.master?.hasProperty("completed")).toBe(false);
		expect(text(vtodos.master, "dtstart")).toBe("2026-12-10T09:00:00Z");
		expect(text(vtodos.master, "rrule")).toBe("FREQ=WEEKLY");
		const occurrence = vtodos["2026-12-10T09:00:00Z"];
		expect(text(occurrence, "status")).toBe("NEEDS-ACTION");
		expect(occurrence?.hasProperty("completed")).toBe(false);
		expect(text(occurrence, "summary")).toBe("Water plants (this week)");
		expect(occurrence?.hasProperty("rrule")).toBe(false);
	});

	it("keeps the finished occurrence first, as its own completed task", async () => {
		const tool = todoTool(registerCompleteTodo, [
			storedTodo("todo-1", ["DUE;VALUE=DATE:20270131", "RRULE:FREQ=MONTHLY"]),
		]);

		const result = await tool.handler({ uid: "todo-1" });

		const [copy, series] = tool.written();
		expect(copy?.headers).toEqual({ "If-None-Match": "*" });
		expect(text(copy?.vtodo, "uid")).not.toBe("todo-1");
		expect(copy?.href).toBe(`/f/tasks/${text(copy?.vtodo, "uid")}.ics`);
		expect(text(copy?.vtodo, "status")).toBe("COMPLETED");
		expect(text(copy?.vtodo, "due")).toBe("2027-01-31");
		expect(copy?.vtodo.hasProperty("rrule")).toBe(false);
		expect(series?.href).toBe("/f/tasks/todo-1.ics");
		expect(series?.headers).toEqual({ "If-Match": '"abc123"' });
		// RFC 5545: a month without the 31st is skipped, not moved to the 28th.
		expect(text(series?.vtodo, "due")).toBe("2027-03-31");
		expect(result.content[0]?.text).toContain("next due 2027-03-31");
	});

	it("does not touch the series when the finished copy cannot be stored", async () => {
		const tool = todoTool(registerCompleteTodo, [
			storedTodo("todo-1", ["DUE;VALUE=DATE:20270104", "RRULE:FREQ=WEEKLY"]),
		]);
		tool.put.mockRejectedValueOnce(new Error("507"));

		await expect(tool.handler({ uid: "todo-1" })).rejects.toThrow("507");
		expect(tool.written()).toHaveLength(1);
	});

	it("skips excluded dates and counts down a limited series", async () => {
		const tool = todoTool(registerCompleteTodo, [
			storedTodo("todo-1", [
				"DUE;VALUE=DATE:20270104",
				"RRULE:FREQ=WEEKLY;COUNT=5",
				"EXDATE;VALUE=DATE:20270111",
			]),
		]);

		await tool.handler({ uid: "todo-1" });

		const series = tool.written()[1]?.vtodo;
		expect(text(series, "due")).toBe("2027-01-18");
		expect(text(series, "rrule")).toBe("FREQ=WEEKLY;COUNT=3");
	});

	it("keeps the local time across a clock change", async () => {
		const tool = todoTool(registerCompleteTodo, [
			storedTodo("todo-1", [
				"DUE;TZID=Europe/Berlin:20270322T090000",
				"RRULE:FREQ=WEEKLY",
			]),
		]);

		const result = await tool.handler({ uid: "todo-1" });

		expect(tool.written()[1]?.ics).toContain(
			"DUE;TZID=Europe/Berlin:20270329T090000"
		);
		expect(result.content[0]?.text).toContain("2027-03-29T07:00:00.000Z");
	});

	it("completes a changed occurrence under its own title", async () => {
		const first = override.map((line) =>
			line.replace("20261210T090000Z", "20261203T090000Z")
		);
		const tool = todoTool(registerCompleteTodo, [
			{ ...storedTodo("todo-1"), ics: resource(seriesMaster, first) },
		]);

		await tool.handler({ uid: "todo-1" });

		const [copy, series] = tool.written();
		expect(text(copy?.vtodo, "summary")).toBe("Water plants (this week)");
		expect(copy?.vtodo.hasProperty("recurrence-id")).toBe(false);
		expect(text(series?.vtodo, "summary")).toBe("Water plants");
		expect(series?.ics).not.toContain("RECURRENCE-ID");
	});

	it("completes the series with its last occurrence", async () => {
		const tool = todoTool(registerCompleteTodo, [
			storedTodo("todo-1", [
				"DUE;VALUE=DATE:20270104",
				"RRULE:FREQ=WEEKLY;COUNT=1",
			]),
		]);

		await tool.handler({ uid: "todo-1" });

		const [write, ...more] = tool.written();
		expect(more).toEqual([]);
		expect(text(write?.vtodo, "status")).toBe("COMPLETED");
	});

	it("keeps a series end written in the old extended form", async () => {
		const master = seriesMaster.map((line) =>
			line.startsWith("RRULE:")
				? "RRULE:FREQ=WEEKLY;UNTIL=2026-12-31T00:00:00Z"
				: line
		);
		const vtodos = await writtenTodos(
			registerCompleteTodo,
			resource(override, master),
			{}
		);

		expect(text(vtodos.master, "status")).toBe("NEEDS-ACTION");
		expect(text(vtodos.master, "rrule")).toBe(
			"FREQ=WEEKLY;UNTIL=20261231T000000Z"
		);
	});

	it("completes a resource that holds only an override", async () => {
		const vtodos = await writtenTodos(
			registerCompleteTodo,
			resource(override),
			{}
		);

		const occurrence = vtodos["2026-12-10T09:00:00Z"];
		expect(text(occurrence, "status")).toBe("COMPLETED");
		expect(occurrence?.hasProperty("completed")).toBe(true);
	});
});
