import { randomUUID } from "node:crypto";
import ICAL from "ical.js";
import type { CalDAVClient } from "ts-caldav";
import { chooseTimeZone } from "./event-time-zone.js";
import { normalizeUntil } from "./recurrence.js";
import type { RecurrenceRuleInput } from "./recurrence-rule.js";
import { formatterFor, wallClockMs } from "./time-zone.js";

// Tasks are edited in their stored iCalendar data. ts-caldav's Todo model has
// no whole-day dates, RRULE or EXDATE: it writes every date as a UTC instant
// and re-writes an EXDATE it does not model as text, which ical.js refuses
// (`invalid date-time value`).

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;
const MAX_SLOTS = 5000;
const CLOSED = ["COMPLETED", "CANCELLED"];

export interface TodoChange {
	description?: string | undefined;
	due?: string | null | undefined;
	location?: string | undefined;
	recurrenceRule?: RecurrenceRuleInput | null | undefined;
	start?: string | null | undefined;
	status?: string | undefined;
	summary?: string | undefined;
}

export interface TodoDoc {
	master: ICAL.Component;
	overrides: ICAL.Component[];
	root: ICAL.Component;
}

export function parseTodoDoc(ics: string, uid: string): TodoDoc {
	const root = new ICAL.Component(ICAL.parse(normalizeUntil(ics)));
	const all = root
		.getAllSubcomponents("vtodo")
		.filter((v) => v.getFirstPropertyValue("uid") === uid);
	const master = all.find((v) => !v.hasProperty("recurrence-id")) ?? all[0];
	if (!master) {
		throw new Error(`Todo not found: ${uid}`);
	}
	return { master, overrides: all.filter((v) => v !== master), root };
}

export const hasTodoAttendees = ({ master, overrides }: TodoDoc): boolean =>
	[master, ...overrides].some((v) => v.hasProperty("attendee"));

const timeOf = (c: ICAL.Component, name: string): ICAL.Time | undefined => {
	const value = c.getFirstPropertyValue(name);
	return value instanceof ICAL.Time ? value : undefined;
};

const anchorOf = (c: ICAL.Component) =>
	timeOf(c, "dtstart") ?? timeOf(c, "due");

const tzidOf = (c: ICAL.Component, name: string): string | undefined => {
	const tzid = c.getFirstProperty(name)?.getParameter("tzid");
	return typeof tzid === "string" ? tzid : undefined;
};

const wallMs = (t: ICAL.Time) =>
	Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);

/** A wall-clock reading in the series' own zone, so slots compare by it. */
function wallIn(time: ICAL.Time, tzid: string | undefined): number {
	const formatter = tzid ? formatterFor(tzid) : undefined;
	return formatter && time.zone === ICAL.Timezone.utcTimezone
		? wallClockMs(formatter, time.toJSDate())
		: wallMs(time);
}

export const showTime = (c: ICAL.Component, name: string) => {
	const time = timeOf(c, name);
	if (!time) {
		return;
	}
	if (time.isDate) {
		return time.toString();
	}
	const formatter = formatterFor(tzidOf(c, name) ?? "");
	if (!formatter || time.zone === ICAL.Timezone.utcTimezone) {
		return time.toJSDate().toISOString();
	}
	const wall = wallMs(time);
	const guess = wall - (wallClockMs(formatter, new Date(wall)) - wall);
	return new Date(
		guess - (wallClockMs(formatter, new Date(guess)) - wall)
	).toISOString();
};

function setTime(
	c: ICAL.Component,
	name: string,
	value: string,
	zone: string | undefined
): void {
	c.removeAllProperties(name);
	const prop = new ICAL.Property(name, c);
	if (DATE_ONLY.test(value)) {
		prop.resetType("date");
		prop.setValue(ICAL.Time.fromDateString(value));
	} else {
		const formatter = zone ? formatterFor(zone) : undefined;
		if (zone && formatter) {
			const wall = new Date(wallClockMs(formatter, new Date(value)));
			prop.setParameter("tzid", zone);
			prop.setValue(
				ICAL.Time.fromDateTimeString(wall.toISOString().slice(0, 19))
			);
		} else {
			prop.setValue(ICAL.Time.fromJSDate(new Date(value), true));
		}
	}
	c.addProperty(prop);
}

function ruleText(rule: RecurrenceRuleInput, wholeDay: boolean): string {
	if (!rule.freq) {
		throw new Error("recurrenceRule needs freq. Nothing was changed.");
	}
	const until =
		rule.until &&
		(wholeDay
			? rule.until.slice(0, 10).replaceAll("-", "")
			: ICAL.Time.fromJSDate(new Date(rule.until), true).toICALString());
	const parts: [string, unknown][] = [
		["FREQ", rule.freq],
		["INTERVAL", rule.interval],
		["COUNT", rule.count],
		["UNTIL", until],
		["BYDAY", rule.byday?.join(",")],
		["BYMONTHDAY", rule.bymonthday?.join(",")],
		["BYMONTH", rule.bymonth?.join(",")],
	];
	return parts
		.filter(([, v]) => v !== undefined && v !== "")
		.map(([k, v]) => `${k}=${v}`)
		.join(";");
}

export const todoRule = (c: ICAL.Component): string | undefined =>
	c.getFirstPropertyValue("rrule")?.toString();

export function touch(c: ICAL.Component): void {
	const now = ICAL.Time.fromJSDate(new Date(), true);
	c.updatePropertyWithValue("dtstamp", now);
	c.updatePropertyWithValue("last-modified", now);
	const sequence = Number(c.getFirstPropertyValue("sequence") ?? 0);
	c.updatePropertyWithValue("sequence", sequence + 1);
}

const REFUSED = "Nothing was changed.";

function setTexts(c: ICAL.Component, change: TodoChange): void {
	const before = c.getFirstPropertyValue("summary");
	for (const name of ["summary", "description", "location"] as const) {
		const value = change[name];
		if (value !== undefined) {
			c.updatePropertyWithValue(name, value);
		}
	}
	if (change.summary === undefined) {
		return;
	}
	// A reminder shows its own text, so one that repeats the title follows it.
	for (const alarm of c.getAllSubcomponents("valarm")) {
		if (alarm.getFirstPropertyValue("description") === before) {
			alarm.updatePropertyWithValue("description", change.summary);
		}
	}
}

/** The zone new times are written in; undefined writes them in UTC. */
function zoneFor(c: ICAL.Component, change: TodoChange): string | undefined {
	const stored = tzidOf(c, "dtstart") ?? tzidOf(c, "due");
	const first = change.start ?? change.due;
	const repeats =
		change.recurrenceRule === undefined
			? c.hasProperty("rrule")
			: change.recurrenceRule !== null;
	// Only a repeating task needs one: its time must survive a clock change.
	return repeats && first && !stored
		? chooseTimeZone({ explicit: undefined, start: first, stored })
		: stored;
}

function setDates(c: ICAL.Component, change: TodoChange): void {
	const zone = zoneFor(c, change);
	for (const [name, value] of [
		["dtstart", change.start],
		["due", change.due],
	] as const) {
		if (value === null) {
			c.removeAllProperties(name);
		} else if (value !== undefined) {
			setTime(c, name, value, zone);
		}
	}
	const start = timeOf(c, "dtstart");
	const due = timeOf(c, "due");
	if (!(start && due)) {
		return;
	}
	if (start.isDate !== due.isDate) {
		throw new Error(
			`start and due must both be plain dates or both have a time. Pass both in the same form. ${REFUSED}`
		);
	}
	if (due.compare(start) < 0) {
		throw new Error(`due is before start. ${REFUSED}`);
	}
}

function setRule(c: ICAL.Component, rule: RecurrenceRuleInput | null): void {
	if (rule === null) {
		for (const name of ["rrule", "rdate", "exdate"]) {
			c.removeAllProperties(name);
		}
		return;
	}
	const anchor = anchorOf(c);
	if (!anchor) {
		throw new Error(`A repeating task needs a due or start date. ${REFUSED}`);
	}
	c.removeAllProperties("rrule");
	c.addPropertyWithValue(
		"rrule",
		ICAL.Recur.fromString(ruleText(rule, anchor.isDate))
	);
}

/** Applies a change to the series; refuses combinations RFC 5545 forbids. */
export function applyTodoChange(c: ICAL.Component, change: TodoChange): void {
	setTexts(c, change);
	setDates(c, change);
	if (change.recurrenceRule !== undefined) {
		setRule(c, change.recurrenceRule);
	} else if (c.hasProperty("rrule") && !anchorOf(c)) {
		throw new Error(`A repeating task needs a due or start date. ${REFUSED}`);
	}
}

interface Slot {
	index: number;
	time: ICAL.Time;
}

/** The open occurrences of a repeating task, first to last. */
function* openSlots({ master, overrides }: TodoDoc): Generator<Slot> {
	const name = master.hasProperty("dtstart") ? "dtstart" : "due";
	const anchor = timeOf(master, name);
	const rule = master.getFirstPropertyValue("rrule");
	if (!(anchor && rule instanceof ICAL.Recur)) {
		return;
	}
	const tzid = tzidOf(master, name);
	const closed = new Set<number>();
	for (const prop of master.getAllProperties("exdate")) {
		for (const value of prop.getValues()) {
			if (value instanceof ICAL.Time) {
				closed.add(wallIn(value, tzid));
			}
		}
	}
	for (const override of overrides) {
		const id = timeOf(override, "recurrence-id");
		if (
			id &&
			CLOSED.includes(String(override.getFirstPropertyValue("status")))
		) {
			closed.add(wallIn(id, tzid));
		}
	}
	const iterator = rule.iterator(anchor);
	for (let index = 0; index < MAX_SLOTS; index += 1) {
		const time = iterator.next();
		if (!time) {
			return;
		}
		if (!closed.has(wallMs(time))) {
			yield { index, time: time.clone() };
		}
	}
}

function shifted(c: ICAL.Component, name: string, seconds: number): void {
	const time = timeOf(c, name);
	const prop = c.getFirstProperty(name);
	if (!(time && prop)) {
		return;
	}
	const moved = time.clone();
	const days = Math.trunc(seconds / 86_400);
	moved.adjust(days, 0, 0, time.isDate ? 0 : seconds - days * 86_400);
	prop.setValue(moved);
}

/** Moves a component's dates and absolute reminders to `slot`. */
function moveTo(c: ICAL.Component, slot: ICAL.Time): void {
	const anchor = anchorOf(c);
	if (!anchor) {
		return;
	}
	const seconds = (wallMs(slot) - wallMs(anchor)) / 1000;
	shifted(c, "dtstart", seconds);
	shifted(c, "due", seconds);
	for (const alarm of c.getAllSubcomponents("valarm")) {
		shifted(alarm, "trigger", seconds);
	}
}

/** The stored exception for `slot`, when the user changed that occurrence. */
function overrideAt(
	{ master, overrides }: TodoDoc,
	slot: ICAL.Time
): ICAL.Component | undefined {
	const tzid = tzidOf(master, "dtstart") ?? tzidOf(master, "due");
	return overrides.find((override) => {
		const id = timeOf(override, "recurrence-id");
		return id !== undefined && wallIn(id, tzid) === wallMs(slot);
	});
}

/** One occurrence as its own component: its exception, or the series at it. */
function occurrenceOf(doc: TodoDoc, slot: ICAL.Time): ICAL.Component {
	const own = overrideAt(doc, slot);
	const shown = new ICAL.Component(
		structuredClone((own ?? doc.master).toJSON())
	);
	if (!own) {
		moveTo(shown, slot);
	}
	return shown;
}

/** The open occurrence a listing shows: the stored dates may be done already. */
export function currentOccurrence(doc: TodoDoc): ICAL.Component {
	const [slot] = openSlots(doc);
	return slot ? occurrenceOf(doc, slot.time) : doc.master;
}

function markDone(c: ICAL.Component): void {
	c.updatePropertyWithValue("status", "COMPLETED");
	c.updatePropertyWithValue("percent-complete", 100);
	c.updatePropertyWithValue(
		"completed",
		ICAL.Time.fromJSDate(new Date(), true)
	);
}

/** One display reminder at `at`, in place of the stored ones; null: none. */
export function addReminder(
	c: ICAL.Component,
	at: string | null,
	text: string
): void {
	c.removeAllSubcomponents("valarm");
	if (at === null) {
		return;
	}
	const alarm = new ICAL.Component("valarm");
	alarm.addPropertyWithValue("action", "DISPLAY");
	alarm.addPropertyWithValue("description", text);
	const trigger = new ICAL.Property("trigger", alarm);
	trigger.resetType("date-time");
	trigger.setValue(ICAL.Time.fromJSDate(new Date(at), true));
	alarm.addProperty(trigger);
	c.addSubcomponent(alarm);
}

/** STATUS and COMPLETED together, as RFC 5545 wants them. */
export function setStatus(c: ICAL.Component, status: string): void {
	if (status === "COMPLETED") {
		if (String(c.getFirstPropertyValue("status")) !== "COMPLETED") {
			markDone(c);
		}
		return;
	}
	c.updatePropertyWithValue("status", status);
	c.removeAllProperties("completed");
	c.removeAllProperties("percent-complete");
}

export type Completion =
	| { kind: "done" }
	| { copy: string; copyUid: string; kind: "advanced" };

/**
 * Completes a task. A repeating one moves on to its next open occurrence and
 * the finished one is kept as a separate completed task, the shape Tasks.org,
 * DAVx5 and Apple Reminders read; the last occurrence completes the series.
 */
export function completeTodo(doc: TodoDoc): Completion {
	const { master, overrides, root } = doc;
	const slots = openSlots(doc);
	const current = slots.next().value as Slot | undefined;
	const next = slots.next().value as Slot | undefined;
	if (!(current && next)) {
		const own = current && overrideAt(doc, current.time);
		if (current) {
			moveTo(master, current.time);
		}
		for (const vtodo of own ? [own, master] : [master]) {
			markDone(vtodo);
		}
		touch(master);
		return { kind: "done" };
	}
	const copyUid = randomUUID();
	const done = occurrenceOf(doc, current.time);
	for (const name of [
		"rrule",
		"rdate",
		"exdate",
		"recurrence-id",
		"sequence",
	]) {
		done.removeAllProperties(name);
	}
	done.removeAllSubcomponents("valarm");
	done.updatePropertyWithValue("uid", copyUid);
	markDone(done);
	const copyRoot = new ICAL.Component("vcalendar");
	copyRoot.addPropertyWithValue("version", "2.0");
	copyRoot.addPropertyWithValue("prodid", "-//caldav-mcp//EN");
	copyRoot.addSubcomponent(done);

	moveTo(master, next.time);
	const rule = master.getFirstPropertyValue("rrule");
	if (rule instanceof ICAL.Recur && rule.count) {
		rule.count -= next.index;
		master.getFirstProperty("rrule")?.setValue(rule);
	}
	// Exceptions before the new first occurrence apply to nothing any more.
	const tzid = tzidOf(master, "dtstart") ?? tzidOf(master, "due");
	const from = wallMs(next.time);
	for (const override of overrides) {
		const id = timeOf(override, "recurrence-id");
		if (id && wallIn(id, tzid) < from) {
			root.removeSubcomponent(override);
		}
	}
	master.updatePropertyWithValue("status", "NEEDS-ACTION");
	master.removeAllProperties("completed");
	master.removeAllProperties("percent-complete");
	touch(master);
	return { copy: copyRoot.toString(), copyUid, kind: "advanced" };
}

type Put = (
	href: string,
	ics: string,
	headers: Record<string, string>
) => Promise<unknown>;

/** Writes through ts-caldav's private PUT, as `writeVtimezones` does. */
export function putTodo(
	client: CalDAVClient,
	href: string,
	ics: string,
	etag?: string
): Promise<unknown> {
	const target = client as unknown as { mkIcsPut: Put };
	return target.mkIcsPut(
		href,
		ics,
		etag ? { "If-Match": etag } : { "If-None-Match": "*" }
	);
}

export function newTodoDoc(uid: string): TodoDoc {
	const root = new ICAL.Component("vcalendar");
	root.addPropertyWithValue("version", "2.0");
	root.addPropertyWithValue("prodid", "-//caldav-mcp//EN");
	const master = new ICAL.Component("vtodo");
	master.addPropertyWithValue("uid", uid);
	root.addSubcomponent(master);
	return { master, overrides: [], root };
}
