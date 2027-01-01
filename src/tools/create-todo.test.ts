import { describe, expect, it } from "vitest";
import { registerCreateTodo } from "./create-todo.js";
import { alarmsOf, text, todoTool } from "./todo-resource.test-support.js";

async function created(args: object) {
	const tool = todoTool(registerCreateTodo);
	const result = await tool.handler(args);
	const [write, ...more] = tool.written();
	if (!write || more.length > 0) {
		throw new Error("expected one write");
	}
	return { result, ...write };
}

describe("registerCreateTodo", () => {
	it("stores a new resource under the uid it returns", async () => {
		const { headers, href, result, vtodo } = await created({
			due: "2026-07-01T09:00:00.000Z",
			summary: "Pay invoice",
		});

		const uid = result.content[0]?.text;
		expect(text(vtodo, "uid")).toBe(uid);
		expect(href).toBe(`/f/tasks/${uid}.ics`);
		expect(headers).toEqual({ "If-None-Match": "*" });
		expect(text(vtodo, "summary")).toBe("Pay invoice");
		expect(text(vtodo, "due")).toBe("2026-07-01T09:00:00Z");
	});

	it("omits optional fields when not provided", async () => {
		const { vtodo } = await created({ summary: "Just a title" });

		for (const name of [
			"due",
			"dtstart",
			"description",
			"location",
			"rrule",
			"completed",
		]) {
			expect(vtodo.hasProperty(name), name).toBe(false);
		}
		expect(text(vtodo, "status")).toBe("NEEDS-ACTION");
		expect(alarmsOf(vtodo)).toEqual([]);
	});

	it("passes status when provided", async () => {
		const { vtodo } = await created({ status: "IN-PROCESS", summary: "s" });

		expect(text(vtodo, "status")).toBe("IN-PROCESS");
	});

	it("records when a task created as done was completed", async () => {
		const { vtodo } = await created({ status: "COMPLETED", summary: "s" });

		expect(vtodo.hasProperty("completed")).toBe(true);
	});

	it("adds one display alarm at reminderAt, described by the summary", async () => {
		const { vtodo } = await created({
			reminderAt: "2026-11-27T09:00:00+01:00",
			summary: "Call the plumber",
		});

		expect(alarmsOf(vtodo)).toEqual([
			{
				action: "DISPLAY",
				description: "Call the plumber",
				trigger: "TRIGGER;VALUE=DATE-TIME:20261127T080000Z",
			},
		]);
	});

	it("adds no alarm for a due date alone", async () => {
		const { vtodo } = await created({
			due: "2026-11-27T17:00:00Z",
			summary: "Call the plumber",
		});

		expect(alarmsOf(vtodo)).toEqual([]);
	});

	it("stores a plain date as a whole day", async () => {
		const { ics } = await created({ due: "2026-11-27", summary: "s" });

		expect(ics).toContain("DUE;VALUE=DATE:20261127");
	});

	it("stores a repeat rule whose end matches a whole-day due", async () => {
		const { vtodo } = await created({
			due: "2026-11-27",
			recurrenceRule: {
				byday: ["FR"],
				freq: "WEEKLY",
				until: "2027-01-29T00:00:00Z",
			},
			summary: "s",
		});

		expect(text(vtodo, "rrule")).toBe("FREQ=WEEKLY;BYDAY=FR;UNTIL=20270129");
	});

	it.each([
		[
			"a repeat rule without a date",
			{ recurrenceRule: { freq: "DAILY" } },
			"needs a due or start date",
		],
		[
			"a whole-day due with a timed start",
			{ due: "2026-11-27", start: "2026-11-26T09:00:00Z" },
			"must both be plain dates",
		],
		[
			"a due before the start",
			{ due: "2026-11-25", start: "2026-11-26" },
			"due is before start",
		],
	])("refuses %s and writes nothing", async (_case, args, message) => {
		const tool = todoTool(registerCreateTodo);

		await expect(tool.handler({ summary: "s", ...args })).rejects.toThrow(
			message
		);
		expect(tool.written()).toEqual([]);
	});
});
