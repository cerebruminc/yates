import { type Types, raw, sqltag } from "@prisma/client/runtime/client";
import { escapeIdentifier } from "./escape";
import type { RuntimeDataModel } from "./expressions";

/** Client method that `createClient` installs to back `findManyWritable`. */
export const FIND_MANY_WRITABLE = "$yatesFindManyWritable";

// These types come from the caller's client rather than `@prisma/client`, so
// they also work with clients generated to a custom output path.
type ModelKey<Client> = {
	[K in keyof Client]: Client[K] extends { findMany: unknown } ? K : never;
}[keyof Client] &
	string;

// `never` unless `id` is a string that identifies a single row by itself.
type StringIds<Delegate> = { id: string } extends Types.Public.Args<
	Delegate,
	"findUnique"
>["where"]
	? readonly string[]
	: never;

/**
 * Builds the query that locks the requested rows. PostgreSQL applies both the
 * SELECT and the UPDATE policies to `SELECT ... FOR SHARE`, and skips the rows
 * that fail either. Identifiers only come from Prisma's model metadata.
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
	// Lock in a stable order so that overlapping calls don't deadlock.
	return sqltag`SELECT ${id} AS "id" FROM "public".${table}
		WHERE ${id} = ANY(${[...new Set(ids)]}::text[]) ORDER BY ${id} FOR SHARE`;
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
	ids: StringIds<Client[Model]>,
	args: Types.Public.Exact<Args, Types.Public.Args<Client[Model], "findMany">>,
): Promise<Types.Public.Result<Client[Model], Args, "findMany">> => {
	const yatesClient = client as any;
	if (typeof yatesClient[FIND_MANY_WRITABLE] !== "function") {
		throw new Error("findManyWritable requires a client created by Yates");
	}

	return yatesClient[FIND_MANY_WRITABLE](model, ids, args);
};
