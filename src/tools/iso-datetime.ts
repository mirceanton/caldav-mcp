import { z } from "zod";

const EXAMPLE = "2026-05-01T09:00:00+02:00";
const strictDateTime = z.iso.datetime({ offset: true });

/**
 * An ISO 8601 datetime with an offset (`Z` or `±hh:mm`), checked by a
 * `refine` rather than `.datetime()`: zod emits `.datetime()` as a long regex
 * `pattern` in the JSON Schema, which grammar-constrained clients such as
 * llama.cpp fail to compile (issue #171). A `refine` is not exported, so the
 * advertised schema is a plain string and the description is the only format
 * hint.
 */
export const isoDateTime = (description: string) =>
	z
		.string()
		.refine((value) => strictDateTime.safeParse(value).success, {
			message: `Invalid datetime, expected ISO 8601 with an offset, e.g. ${EXAMPLE}`,
		})
		.describe(
			`${description} (ISO 8601 with an offset, e.g. ${EXAMPLE} or 2026-05-01T07:00:00Z)`
		);

/** A due or start of a task: a plain date, or a datetime with an offset. */
export const taskDate = (description: string) =>
	z
		.string()
		.refine(
			(value) =>
				z.iso.date().safeParse(value).success ||
				strictDateTime.safeParse(value).success,
			{
				message: `Invalid date, expected YYYY-MM-DD or ISO 8601 with an offset, e.g. ${EXAMPLE}`,
			}
		)
		.describe(
			`${description}: a plain date (YYYY-MM-DD) for a whole day, or ISO 8601 with an offset, e.g. ${EXAMPLE}`
		);

/**
 * A `taskDate` that null clears. The description is set again on the wrapper,
 * where clients and the generated docs read it.
 */
export const nullableTaskDate = (description: string) => {
	const date = taskDate(description);
	return date
		.nullable()
		.optional()
		.describe(date.description ?? "");
};
