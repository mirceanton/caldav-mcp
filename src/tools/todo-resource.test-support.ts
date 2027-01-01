import { McpServer } from "@modelcontextprotocol/server";
import ICAL from "ical.js";
import type { Todo } from "ts-caldav";
import { CalDAVClient } from "ts-caldav";
import { vi } from "vitest";
import type { Accounts } from "../accounts.js";
import { singleAccount } from "../accounts.js";

// A recurring task stored as one resource: a weekly series and an override
// of one occurrence (issue #313).

export const seriesMaster = [
	"BEGIN:VTODO",
	"UID:todo-1",
	"DTSTAMP:20261201T090000Z",
	"DTSTART:20261203T090000Z",
	"RRULE:FREQ=WEEKLY",
	"SUMMARY:Water plants",
	"STATUS:NEEDS-ACTION",
	"END:VTODO",
];

export const override = [
	"BEGIN:VTODO",
	"UID:todo-1",
	"DTSTAMP:20261201T090000Z",
	"RECURRENCE-ID:20261210T090000Z",
	"DTSTART:20261210T090000Z",
	"SUMMARY:Water plants (this week)",
	"STATUS:NEEDS-ACTION",
	"END:VTODO",
];

export function resource(...vtodos: string[][]): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Example Corp//Calendar//EN",
		...vtodos.flat(),
		"END:VCALENDAR",
	].join("\r\n");
}

function multistatus(ics: string): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
	<d:response>
		<d:href>/f/tasks/todo-1.ics</d:href>
		<d:propstat>
			<d:prop>
				<d:getetag>"abc123"</d:getetag>
				<cal:calendar-data>${ics}</cal:calendar-data>
			</d:prop>
			<d:status>HTTP/1.1 200 OK</d:status>
		</d:propstat>
	</d:response>
</d:multistatus>`;
}

type Handler = (args: { calendarUrl: string; uid: string }) => Promise<unknown>;

/**
 * Runs a todo tool through ts-caldav's own reader and writer, with only the
 * HTTP calls stubbed, and returns the VTODOs it writes to the stored resource
 * by RECURRENCE-ID ("master" for the one without).
 */
export async function writtenTodos<Args extends object>(
	register: (accounts: Accounts, server: McpServer) => void,
	storedIcs: string,
	args: Args
): Promise<Record<string, ICAL.Component>> {
	const client = new CalDAVClient({
		auth: { password: "secret", type: "basic", username: "user" },
		baseUrl: "https://caldav.example.com",
	});
	vi.spyOn(client, "report").mockResolvedValue(multistatus(storedIcs));
	vi.spyOn(client, "getCtag").mockResolvedValue("ctag");
	const put = vi
		.spyOn(client, "mkIcsPut")
		.mockResolvedValue({ data: "", headers: {}, status: 204 });

	let handler: Handler | undefined;
	const server = new McpServer({ name: "test-server", version: "0.1.0" });
	server.registerTool = vi.fn((_name: string, _config: unknown, h: Handler) => {
		handler = h;
	}) as unknown as typeof server.registerTool;
	register(singleAccount(client), server);
	if (!handler) {
		throw new Error("handler not registered");
	}
	await handler({ calendarUrl: "/f/tasks/", uid: "todo-1", ...args });

	const [written, ...more] = put.mock.calls
		.filter(([href]) => String(href).endsWith("/f/tasks/todo-1.ics"))
		.map((call) => call[1]);
	if (written === undefined || more.length > 0) {
		throw new Error(`expected one write, got ${put.mock.calls.length}`);
	}
	return vtodosOf(written);
}

/** The VTODOs of a resource by RECURRENCE-ID ("master" without one). */
function vtodosOf(ics: string): Record<string, ICAL.Component> {
	return Object.fromEntries(
		new ICAL.Component(ICAL.parse(ics))
			.getAllSubcomponents("vtodo")
			.map((vtodo) => [
				vtodo.getFirstPropertyValue("recurrence-id")?.toString() ?? "master",
				vtodo,
			])
	);
}

/** A task as ts-caldav returns it, stored with `lines` besides its basics. */
export function storedTodo(
	uid: string,
	lines: string[] = [],
	href = `/f/tasks/${uid}.ics`
): Todo {
	const has = (name: string) => lines.some((line) => line.startsWith(name));
	return {
		etag: '"abc123"',
		href,
		ics: resource([
			"BEGIN:VTODO",
			`UID:${uid}`,
			"DTSTAMP:20261201T090000Z",
			...(has("SUMMARY") ? [] : ["SUMMARY:Original"]),
			...(has("STATUS") ? [] : ["STATUS:NEEDS-ACTION"]),
			...lines,
			"END:VTODO",
		]),
		summary: "Original",
		uid,
	};
}

interface Written {
	headers: Record<string, string>;
	href: string;
	ics: string;
	vtodo: ICAL.Component;
}

type ToolResult = Promise<{ content: { text: string; type: string }[] }>;

/**
 * A todo tool on a client that holds `stored` at each task's uid-derived href,
 * or finds them only by listing the calendar (`listed`).
 */
export function todoTool(
	register: (accounts: Accounts, server: McpServer) => void,
	stored: Todo[] = [],
	listed: Todo[] = []
) {
	// Kept apart: the account wraps the client's own mkIcsPut.
	const put = vi.fn().mockResolvedValue({ data: "", headers: {}, status: 204 });
	const client = {
		getTodos: vi.fn().mockResolvedValue(listed),
		getTodosByHref: vi.fn().mockResolvedValue(stored),
		mkIcsPut: put,
	};
	let registered: ((args: object) => ToolResult) | undefined;
	const server = new McpServer({ name: "test-server", version: "0.1.0" });
	server.registerTool = vi.fn(
		(_name: string, _config: unknown, h: typeof registered) => {
			registered = h;
		}
	) as unknown as typeof server.registerTool;
	register(singleAccount(client as unknown as CalDAVClient), server);
	return {
		client,
		handler: async (args: object): ToolResult => {
			if (!registered) {
				throw new Error("handler not registered");
			}
			return await registered({ calendarUrl: "/f/tasks/", ...args });
		},
		put,
		/** Every write, in order, with the first VTODO of each. */
		written: (): Written[] =>
			put.mock.calls.map(([href, ics, headers]) => ({
				headers,
				href,
				ics,
				vtodo: new ICAL.Component(ICAL.parse(ics)).getFirstSubcomponent(
					"vtodo"
				) as ICAL.Component,
			})),
	};
}

/** The stored lines of a VTODO's reminders. */
export const alarmsOf = (vtodo: ICAL.Component | undefined) =>
	(vtodo?.getAllSubcomponents("valarm") ?? []).map((alarm) => ({
		action: text(alarm, "action"),
		description: text(alarm, "description"),
		trigger: alarm.getFirstProperty("trigger")?.toICALString(),
	}));

export const text = (vtodo: ICAL.Component | undefined, name: string) =>
	vtodo?.getFirstPropertyValue(name)?.toString();
