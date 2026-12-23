import { type Types, raw, sqltag } from "@prisma/client/runtime/client";
import isEqual from "lodash/isEqual";
import { escapeIdentifier } from "./escape";
import type { RuntimeDataModel } from "./expressions";

/** Client method that `createClient` installs to back `findManyWritable`. */
export const FIND_MANY_WRITABLE = "$yatesFindManyWritable";

/** Marks the `findMany` request whose rows `createClient` must lock first. */
export const WRITABLE_READ = Symbol("yates.writableRead");

// These types come from the caller's client rather than `@prisma/client`, so
// they also work with clients generated to a custom output path.
type ModelKey<Client> = {
	[K in keyof Client]: Client[K] extends { findMany: unknown } ? K : never;
}[keyof Client] &
	string;

// Check each delegate separately when the model name is a union.
type HasStringId<Delegate> = Delegate extends unknown
	? { id: string } extends Types.Public.Args<Delegate, "findUnique">["where"]
		? true
		: false
	: never;

/**
 * Builds the query that locks the requested rows. PostgreSQL applies both the
 * SELECT and the UPDATE policies to `SELECT ... FOR NO KEY UPDATE`, and skips
 * the rows that fail either. Unlike `FOR SHARE`, two transactions can't both
 * hold this lock and then deadlock when each updates the row. Identifiers only
 * come from Prisma's model metadata.
 */
export const createWritableLockQuery = (
	runtimeDataModel: RuntimeDataModel,
	modelKey: string,
	ids: readonly string[],
) => {
	const modelName = Object.keys(runtimeDataModel.models).find(
		(name) => name.charAt(0).toLowerCase() + name.slice(1) === modelKey,
	);
	if (!modelName) {
		throw new Error(`findManyWritable: unknown model "${modelKey}"`);
	}

	const model = runtimeDataModel.models[modelName];
	const idField = model.fields.find(({ name }) => name === "id");
	if (idField?.kind !== "scalar" || idField.type !== "String") {
		throw new Error(
			`findManyWritable: ${modelName} must have a String "id" field`,
		);
	}

	const table = raw(escapeIdentifier(model.dbName || modelName));
	const id = raw(escapeIdentifier(idField.dbName || idField.name));
	// Take the locks in a consistent order for overlapping sets of IDs.
	return sqltag`SELECT ${id} AS "id" FROM "public".${table}
		WHERE ${id} = ANY(${[...new Set(ids)]}::text[])
		ORDER BY ${id} FOR NO KEY UPDATE`;
};

/** Checks that every row that matches `where` also matches `filter`. */
const includesFilter = (where: any, filter: object): boolean =>
	isEqual(where, filter) ||
	[where?.AND ?? []].flat().some((part) => includesFilter(part, filter));

/** Adds a filter to `findMany` arguments without moving the other filters. */
const addFilter = (args: any, filter: object) =>
	includesFilter(args?.where, filter)
		? args
		: {
				...args,
				where: {
					...args?.where,
					AND: [...[args?.where?.AND ?? []].flat(), filter],
				},
		  };

/**
 * Locks the writable rows, then reads only those. The savepoint keeps the
 * caller's transaction usable if either step fails.
 */
export const lockAndRead = async (
	tx: any,
	read: { lockQuery: unknown; locked: boolean },
	args: any,
	query: (args: any, hooks: object) => Promise<any>,
) => {
	await tx.$executeRawUnsafe("SAVEPOINT yates_writable_read");
	try {
		const writable: { id: string }[] = await tx.$queryRaw(read.lockQuery);
		const filter = { id: { in: writable.map(({ id }) => id) } };
		type Row = { id?: string };
		let fetched: Map<Row, string | undefined> | undefined;

		// Extensions applied after Yates see the filter, but could replace it or
		// return other rows. Prisma calls these hooks closer to the database.
		const rows = await query(addFilter(args, filter), {
			argsMapper: (finalArgs: any) => {
				const filtered = addFilter(finalArgs, filter);
				// Prisma handles take: 0 locally. Even a WHERE false query can
				// spend seconds compiling complex row-level security policies.
				return writable.length ? filtered : { ...filtered, take: 0 };
			},
			unpacker: (result: Row[]) => {
				fetched ??= new Map();
				for (const row of result) fetched.set(row, row.id);
				return result;
			},
		});
		// A projection can omit the ID. Consume each original row once and
		// check that an extension hasn't changed its ID in place.
		const checked = (row: Row) =>
			fetched?.get(row) === row.id && fetched?.delete(row);
		if (!fetched || rows.length > writable.length || !rows.every(checked)) {
			throw new Error(
				"findManyWritable: a query extension returned rows without checking them. Extensions applied after Yates must return the row objects that they receive",
			);
		}

		await tx.$executeRawUnsafe("RELEASE SAVEPOINT yates_writable_read");
		read.locked = true;
		return rows;
	} catch (error) {
		try {
			await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT yates_writable_read");
			await tx.$executeRawUnsafe("RELEASE SAVEPOINT yates_writable_read");
		} catch {
			// Preserve the query error if the transaction has already ended.
		}
		throw error;
	}
};

/**
 * Runs a normal `findMany` over the rows in `ids` that the current role may
 * both read and update. PostgreSQL decides this from the existing policies and
 * nothing is written. Rows that fail either policy are left out, so compare the
 * result with `ids` when every row is required.
 *
 * @param client A client returned by `createYatesClient` or `setup`.
 * @param model The model's property on the client, such as `"user"`.
 * @param ids The rows to check.
 * @param args Any `findMany` arguments. They apply to the writable rows.
 */
export const findManyWritable = async <
	Client,
	Model extends ModelKey<Client>,
	Args,
>(
	client: Client,
	model: Model,
	ids: HasStringId<Client[Model]> extends true ? readonly string[] : never,
	args: Types.Public.Exact<Args, Types.Public.Args<Client[Model], "findMany">>,
): Promise<Types.Public.Result<Client[Model], Args, "findMany">> => {
	const yatesClient = client as any;
	if (typeof yatesClient[FIND_MANY_WRITABLE] !== "function") {
		throw new Error("findManyWritable requires a client created by Yates");
	}

	return yatesClient[FIND_MANY_WRITABLE](model, ids, args);
};
