import { McpServer } from "@modelcontextprotocol/server";
import ICAL from "ical.js";
import { CalDAVClient } from "ts-caldav";
import { describe, expect, it, vi } from "vitest";
import type { AccessLevel } from "../access.js";
import type { Accounts } from "../accounts.js";
import { singleAccount } from "../accounts.js";
import { registerDeleteEvent } from "./delete-event.js";
import { registerUpdateEvent } from "./update-event.js";

// One occurrence of a series, through ts-caldav's own reader and writer, with
// only the HTTP calls stubbed.

const series = (...extra: string[]) =>
	[
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Example Corp//Calendar//EN",
		"BEGIN:VEVENT",
		"UID:sync",
		"DTSTAMP:20270101T000000Z",
		"DTSTART:20270301T090000Z",
		"DTEND:20270301T093000Z",
		"RRULE:FREQ=WEEKLY;COUNT=4",
		"SUMMARY:Weekly sync",
		...extra,
		"END:VEVENT",
		"END:VCALENDAR",
	].join("\r\n");

type Register = (
	accounts: Accounts,
	server: McpServer,
	access?: AccessLevel
) => void;
type Handler = (args: object) => Promise<unknown>;

function tool(register: Register, ics: string, access?: AccessLevel) {
	const client = new CalDAVClient({
		auth: { password: "secret", type: "basic", username: "user" },
		baseUrl: "https://caldav.example.com",
	});
	vi.spyOn(
		client,
		"report"
	).mockResolvedValue(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
	<d:response>
		<d:href>/f/cal/sync.ics</d:href>
		<d:propstat>
			<d:prop>
				<d:getetag>"abc123"</d:getetag>
				<cal:calendar-data>${ics}</cal:calendar-data>
			</d:prop>
			<d:status>HTTP/1.1 200 OK</d:status>
		</d:propstat>
	</d:response>
</d:multistatus>`);
	vi.spyOn(client, "getCtag").mockResolvedValue("ctag");
	vi.spyOn(client, "getIcs").mockResolvedValue({ etag: '"abc123"', ics });
	vi.spyOn(client, "getETag").mockResolvedValue('"abc123"');
	const remove = vi.spyOn(client, "deleteEvent").mockResolvedValue(undefined);
	const put = vi
		.spyOn(client, "mkIcsPut")
		.mockResolvedValue({ data: "", headers: {}, status: 204 });
	let handler: Handler | undefined;
	const server = new McpServer({ name: "test-server", version: "0.1.0" });
	server.registerTool = vi.fn((_name: string, _config: unknown, h: Handler) => {
		handler = h;
	}) as unknown as typeof server.registerTool;
	register(singleAccount(client), server, access);
	return {
		call: async (args: object) => {
			if (!handler) {
				throw new Error("handler not registered");
			}
			return await handler({ calendarUrl: "/f/cal/", uid: "sync", ...args });
		},
		put,
		remove,
		vevents: () =>
			put.mock.calls.flatMap(([, written]) =>
				new ICAL.Component(ICAL.parse(written))
					.getAllSubcomponents("vevent")
					.map((v) => ({
						end: v.getFirstPropertyValue("dtend")?.toString(),
						excluded: v.getFirstPropertyValue("exdate")?.toString(),
						slot: v.getFirstPropertyValue("recurrence-id")?.toString(),
						start: v.getFirstPropertyValue("dtstart")?.toString(),
						summary: v.getFirstPropertyValue("summary"),
					}))
			),
	};
}

const occurrenceStart = "2027-03-08T09:00:00.000Z";
const untouched = {
	end: "2027-03-01T09:30:00Z",
	start: "2027-03-01T09:00:00Z",
	summary: "Weekly sync",
};

describe("occurrenceStart", () => {
	it("removes one occurrence and keeps the series", async () => {
		const { call, remove, vevents } = tool(registerDeleteEvent, series());

		await call({ occurrenceStart });

		expect(remove).not.toHaveBeenCalled();
		expect(vevents()).toMatchObject([
			{ ...untouched, excluded: "2027-03-08T09:00:00Z" },
		]);
	});

	it("moves one occurrence and keeps its length", async () => {
		const { call, vevents } = tool(registerUpdateEvent, series());

		await call({
			occurrenceStart,
			start: "2027-03-09T14:00:00Z",
			summary: "Moved sync",
		});

		expect(vevents()).toMatchObject([
			untouched,
			{
				end: "2027-03-09T14:30:00Z",
				slot: "2027-03-08T09:00:00Z",
				start: "2027-03-09T14:00:00Z",
				summary: "Moved sync",
			},
		]);
	});

	it.each([
		["update_event", registerUpdateEvent, { summary: "x" }],
		["delete_event", registerDeleteEvent, {}],
	])(
		"%s refuses a date the series does not have",
		async (_n, register, args) => {
			const { call, put, remove } = tool(register, series());

			await expect(
				call({ ...args, occurrenceStart: "2027-03-09T09:00:00Z" })
			).rejects.toThrow("no occurrence at");
			expect(put).not.toHaveBeenCalled();
			expect(remove).not.toHaveBeenCalled();
		}
	);

	it("refuses an event that does not repeat", async () => {
		const { call, put } = tool(
			registerDeleteEvent,
			series().replace("RRULE:FREQ=WEEKLY;COUNT=4\r\n", "")
		);

		await expect(call({ occurrenceStart })).rejects.toThrow("does not repeat");
		expect(put).not.toHaveBeenCalled();
	});

	it("refuses fields that only the series can have", async () => {
		const { call, put } = tool(registerUpdateEvent, series());

		await expect(
			call({ occurrenceStart, recurrenceRule: { freq: "DAILY" } })
		).rejects.toThrow("recurrenceRule cannot be changed for one occurrence");
		expect(put).not.toHaveBeenCalled();
	});

	it.each([
		["update_event", registerUpdateEvent, { summary: "x" }],
		["delete_event", registerDeleteEvent, {}],
	])("%s refuses guests at no-send", async (_name, register, args) => {
		const { call, put, remove } = tool(
			register,
			series("ATTENDEE:mailto:guest@example.com"),
			"no-send"
		);

		await expect(call({ ...args, occurrenceStart })).rejects.toThrow(
			"the event has attendees"
		);
		expect(put).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});
});
