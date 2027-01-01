import ICAL from "ical.js";
import type { Event } from "ts-caldav";
import { expandEvents, normalizeUntil } from "./recurrence.js";
import { localDayToWholeDayDate, toWholeDayDate } from "./whole-day-date.js";

const DAY_MS = 86_400_000;

/** The series' repeat rule as iCalendar text, read from the stored resource. */
export function seriesRule(event: Event): string | undefined {
	if (!event.ics) {
		return undefined;
	}
	try {
		const root = new ICAL.Component(ICAL.parse(normalizeUntil(event.ics)));
		return root
			.getAllSubcomponents("vevent")
			.find(
				(v) =>
					v.getFirstPropertyValue("uid") === event.uid && v.hasProperty("rrule")
			)
			?.getFirstPropertyValue("rrule")
			?.toString();
	} catch {
		return undefined;
	}
}

/** `occurrenceStart` as ts-caldav takes it, or an error when there is none. */
export function findOccurrence(events: Event[], value: string): Date {
	const master = events.find((event) => !event.recurrenceId);
	if (!(master && (master.recurrenceRule || master.rdates?.length))) {
		throw new Error(
			"This event does not repeat, so leave out occurrenceStart. Nothing was changed."
		);
	}
	const wanted = master.wholeDay
		? new Date(`${value.slice(0, 10)}T00:00:00`)
		: new Date(value);
	const at = wanted.getTime();
	const known =
		events.some((event) => event.recurrenceId?.getTime() === at) ||
		expandEvents(
			[master],
			new Date(at - DAY_MS),
			new Date(at + 2 * DAY_MS)
		).some((o) => (o.slot ?? o.start).getTime() === at);
	if (Number.isNaN(at) || !known) {
		throw new Error(
			`The series has no occurrence at ${value}. Pass occurrenceStart exactly as list_events returns it. Nothing was changed.`
		);
	}
	return master.wholeDay ? toWholeDayDate(value) : wanted;
}

export const showSlot = (slot: Date, wholeDay: boolean | undefined) =>
	wholeDay
		? localDayToWholeDayDate(slot).toISOString().slice(0, 10)
		: slot.toISOString();
