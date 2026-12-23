import * as crypto from "crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import {
	PrismaClientKnownRequestError,
	PrismaClientValidationError,
} from "@prisma/client/runtime/client";
import { AsyncLocalStorage, AsyncResource } from "async_hooks";
import logger from "debug";
import cloneDeep from "lodash/cloneDeep";
import difference from "lodash/difference";
import flatMap from "lodash/flatMap";
import isEqual from "lodash/isEqual";
import map from "lodash/map";
import toPairs from "lodash/toPairs";
import { Expression, RuntimeDataModel, expressionToSQL } from "./expressions";
import {
	FIND_MANY_WRITABLE,
	WRITABLE_READ,
	createWritableLockQuery,
	lockAndRead,
} from "./find-many-writable";

export { findManyWritable } from "./find-many-writable";

const VALID_OPERATIONS = ["SELECT", "UPDATE", "INSERT", "DELETE"] as const;
// Reconcile once to restore shared policies removed by version 1 migrations.
const SETUP_MANIFEST_VERSION = "2";
const YATES_VERSION = require("../package.json").version as string;

const debug = logger("yates");

type Operation = (typeof VALID_OPERATIONS)[number];
export type Models = Prisma.ModelName;
type PrismaExecutor = Pick<
	PrismaClient,
	"$executeRawUnsafe" | "$queryRawUnsafe" | "$queryRaw"
>;

interface PgYatesAbility {
	id: number;
	ability_model: string;
	ability_name: string;
	ability_policy_name: string;
	ability_description: string;
	ability_operation: string;
	ability_expression: string;
}

interface PgPolicy {
	policyname: string;
	tablename: string;
	cmd: "SELECT" | "INSERT" | "UPDATE" | "DELETE";
	qual: string | null;
	with_check: string | null;
}

interface PgRole {
	rolname: string;
}

interface PgClassRLSState {
	relrowsecurity: boolean;
}

interface ResolvedSetupAbilityExpression {
	abilityExpression: string;
	policyExpression: string;
}

interface PgYatesSchemaSync {
	manifest_hash: string;
}

export interface SetupMetadata {
	appName?: string;
	appRevision?: string;
	appVersion?: string;
}

export interface SetupValidationResult {
	actualHash: string;
	expectedHash: string;
	manifestId: string;
}

export interface SetupManifestAbility {
	expression: string | null;
	model: string;
	operation: Operation;
	policyName: string;
	slug: string;
}

export interface SetupManifestRole {
	grants: string[] | "*";
	roleName: string;
}

export interface SetupManifest {
	abilities: SetupManifestAbility[];
	databaseScope: string;
	roles: SetupManifestRole[];
}

interface QueryScope {
	pgRole: string;
	settings: Record<string, string | number>;
}

interface ClientOptions {
	/** The maximum amount of time Yates will wait to acquire a transaction from the database. The default value is 30 seconds. */
	txMaxWait?: number;
	/** The maximum amount of time the Yates query transaction can run before being canceled and rolled back. The default value is 30 seconds. */
	txTimeout?: number;
}

export interface Ability<ContextKeys extends string, M extends Models> {
	description?: string;
	expression?: Expression<ContextKeys, M>;
	operation: Operation;
	model?: M;
	slug?: string;
}

// This creates a union type of all possible abilities for a given set of models
export type AllAbilities<ContextKeys extends string, YModels extends Models> = {
	[model in YModels]: Ability<ContextKeys, model>;
}[YModels];

type CRUDOperations = "read" | "create" | "update" | "delete";
export type DefaultAbilities<
	ContextKeys extends string = string,
	YModels extends Models = Models,
> = {
	[Model in YModels]: {
		[op in CRUDOperations]: Ability<ContextKeys, Model>;
	};
};
export type CustomAbilities<
	ContextKeys extends string = string,
	YModels extends Models = Models,
> = {
	[model in YModels]?: {
		[op in string]?: Ability<ContextKeys, model>;
	};
};

export type GetContextFn<ContextKeys extends string = string> = () => {
	role: string;
	transactionId?: string;
	context?: {
		[key in ContextKeys]: string | number | string[];
	};
} | null;

declare module "@prisma/client" {
	interface PrismaClient {
		_executeRequest: (params: any) => Promise<any>;
	}
}

export interface SetupParams<
	ContextKeys extends string = string,
	YModels extends Models = Models,
	K extends CustomAbilities<ContextKeys, YModels> = CustomAbilities<
		ContextKeys,
		YModels
	>,
> {
	/**
	 * The Prisma client instance. Used for database queries and model introspection.
	 */
	prisma: PrismaClient;
	/**
	 * Custom abilities to add to the default abilities.
	 */
	customAbilities?: K;
	/**
	 * A function that returns the roles for your application.
	 * This is parameterised by the abilities, so you can use it to create roles that are a combination of abilities.
	 */
	getRoles: (abilities: DefaultAbilities<ContextKeys, YModels> & K) => {
		[role: string]: AllAbilities<ContextKeys, YModels>[] | "*";
	};
	/**
	 * A function that returns the context for the current request.
	 * This is called on every prisma query, and is needed to determine the current user's role.
	 * You can also provide additional context here, which will be available in any RLS expressions you've defined.
	 * Returning `null` will result in the permissions being skipped entirely.
	 */
	getContext: GetContextFn<ContextKeys>;
	metadata?: SetupMetadata;
	options?: ClientOptions;
}

export type SetupMigrationParams<
	ContextKeys extends string = string,
	YModels extends Models = Models,
	K extends CustomAbilities<ContextKeys, YModels> = CustomAbilities<
		ContextKeys,
		YModels
	>,
> = Omit<SetupParams<ContextKeys, YModels, K>, "getContext">;

export class YatesSetupManifestMismatchError extends Error {
	constructor(
		public readonly manifestId: string,
		public readonly expectedHash: string,
		public readonly actualHash: string | null,
	) {
		super(
			`Yates setup manifest mismatch for ${manifestId}. Expected ${expectedHash}, found ${
				actualHash ?? "none"
			}. Run the explicit Yates migration before starting the runtime client.`,
		);
		this.name = "YatesSetupManifestMismatchError";
	}
}

/**
 * This function is used to take a lock that is automatically released at the end of the current transaction.
 * This is very convenient for ensuring we don't hit concurrency issues when running setup code.
 */
const takeLock = (prisma: PrismaExecutor) =>
	prisma.$executeRawUnsafe(
		"SELECT pg_advisory_xact_lock(2142616474639426746);",
	);

const upsertAbility = (
	prisma: PrismaExecutor,
	ability: Omit<PgYatesAbility, "id" | "created_at" | "updated_at">,
) => {
	const {
		ability_model,
		ability_name,
		ability_policy_name,
		ability_description,
		ability_operation,
		ability_expression,
	} = ability;
	return prisma.$queryRaw`
		INSERT INTO _yates._yates_abilities (ability_model, ability_name, ability_policy_name, ability_description, ability_operation, ability_expression)
		VALUES (${ability_model}, ${ability_name}, ${ability_policy_name}, ${ability_description}, ${ability_operation}, ${ability_expression})
		ON CONFLICT (ability_policy_name) DO UPDATE
		SET ability_model = EXCLUDED.ability_model, ability_name = EXCLUDED.ability_name, ability_description = EXCLUDED.ability_description, ability_operation = EXCLUDED.ability_operation, ability_expression = EXCLUDED.ability_expression, updated_at = now();
	`;
};

const isMissingYatesSchemaError = (error: unknown) => {
	const code = (error as { code?: string })?.code;
	const message = (error as { message?: string })?.message ?? "";
	return (
		code === "42P01" ||
		code === "3F000" ||
		message.includes("_yates_schema_syncs") ||
		message.includes('schema "_yates" does not exist')
	);
};

/**
 * In PostgreSQL, the maximum length for a role or policy name is 63 bytes.
 * This limitation is derived from the value of the NAMEDATALEN configuration parameter,
 * which is set to 64 bytes by default. One byte is reserved for the null-terminator,
 * leaving 63 bytes for the actual role name.
 * This function hashes the ability name to ensure it is within the 63 byte limit.
 */
const hashWithPrefix = (prefix: string, abilityName: string) => {
	const hash = crypto.createHash("sha256");
	hash.update(abilityName);
	const hashedAbilityName = hash.digest("hex");
	const maxLength = 63 - prefix.length;
	return prefix + hashedAbilityName.slice(0, maxLength);
};

// Sanitize a single string by ensuring the it has only lowercase alpha characters and underscores
export const sanitizeSlug = (slug: string) =>
	slug
		.toLowerCase()
		.replace(/-/g, "_")
		.replace(/[^a-z0-9_]/gi, "");

/** Runs a query as the scoped role in an open transaction, then clears the scope. */
const runInScope = async <T>(
	tx: PrismaExecutor,
	{ pgRole, settings }: QueryScope,
	run: () => Promise<T>,
): Promise<T> => {
	let operationError: unknown;
	let operationFailed = false;
	let operationResult: T | undefined;

	try {
		await tx.$queryRawUnsafe(`SET LOCAL ROLE ${pgRole}`);
		for (const [key, value] of toPairs(settings)) {
			await tx.$queryRaw`SELECT set_config(${key}, ${value.toString()}, true);`;
		}

		operationResult = await run();
	} catch (error) {
		operationError = error;
		operationFailed = true;
	}

	let cleanupError: unknown;
	let cleanupFailed = false;
	try {
		for (const key of Object.keys(settings)) {
			await tx.$queryRaw`SELECT set_config(${key}, '', true);`;
		}
		await tx.$queryRawUnsafe("RESET ROLE");
	} catch (error) {
		cleanupError = error;
		cleanupFailed = true;
	}

	if (operationFailed) {
		throw operationError;
	}

	if (cleanupFailed) {
		throw cleanupError;
	}

	return operationResult as T;
};

interface ActiveQuery {
	transactionId: string;
	scope: QueryScope | null;
	ended: boolean;
	shared: boolean;
}

/**
 * The queries that the caller runs inside of. An extension applied after Yates
 * can query its own transaction, or reach it again through another one.
 */
const activeQueries = new AsyncLocalStorage<ActiveQuery[]>();

const findActiveQuery = (transactionId: string) =>
	activeQueries
		.getStore()
		?.find((q) => !q.ended && q.transactionId === transactionId);

// Prisma shares one transaction ID across savepoints. Once a parent rolls
// back, a late child query or commit would affect the enclosing transaction.
const IS_ROLLED_BACK = Symbol("yates.isRolledBack");
/** The client that opened the transaction, including any later extensions. */
const OPENED_BY = Symbol("yates.openedBy");
type InteractiveTransaction = {
	id: string;
	[IS_ROLLED_BACK]?: () => boolean;
	[OPENED_BY]?: any;
};

/** The last queued operation for each interactive transaction. */
const transactionQueues = new Map<string, Promise<void>>();

/** Runs an operation after the earlier ones on the same transaction. */
const enqueue = async <T>(
	transaction: InteractiveTransaction,
	operation: () => Promise<T>,
): Promise<T> => {
	const transactionId = transaction.id;
	pendingReads.delete(transactionId);
	const run = async () => {
		if (transaction[IS_ROLLED_BACK]?.()) {
			// Prisma can't tell that a savepoint is gone. Report it the way that
			// Prisma reports any other closed transaction.
			throw new PrismaClientKnownRequestError(
				"Transaction API error: Transaction already closed: A query or nested transaction cannot be executed on a transaction that was rolled back.",
				{
					code: "P2028",
					clientVersion: transaction[OPENED_BY]?._clientVersion,
				},
			);
		}
		return operation();
	};
	if (findActiveQuery(transactionId)) {
		// An extension applied after Yates sent this from inside its own query,
		// so waiting for that query's turn to end would be a deadlock.
		return run();
	}

	const result = Promise.resolve(transactionQueues.get(transactionId)).then(
		run,
	);
	const clear = () => {
		if (transactionQueues.get(transactionId) === end) {
			transactionQueues.delete(transactionId);
		}
	};
	const end = result.then(clear, clear);
	transactionQueues.set(transactionId, end);
	return result;
};

/**
 * Track rollbacks at every level. Each nested transaction uses a savepoint
 * on its parent's connection, so queue its boundaries with the model queries.
 */
const queueSavepoints = (client: any, parent?: InteractiveTransaction) => {
	const engine = client._engine;
	let rolledBack = false;
	const isRolledBack = (): boolean =>
		rolledBack || !!parent?.[IS_ROLLED_BACK]?.();
	return {
		transaction: (action: string, ...params: unknown[]) => {
			const run = async () => {
				if (action === "rollback") {
					rolledBack = true;
				}
				const info = await engine.transaction(action, ...params);
				return (
					info && {
						...info,
						[IS_ROLLED_BACK]: isRolledBack,
						[OPENED_BY]: client,
					}
				);
			};
			if (parent && findActiveQuery(parent.id)?.shared)
				throw new Error(
					"Cannot start a savepoint inside a shared Yates read group",
				);
			return parent ? enqueue(parent, run) : run();
		},
	};
};

const readOperations = new Set([
	"findUnique",
	"findUniqueOrThrow",
	"findFirst",
	"findFirstOrThrow",
	"findMany",
	"count",
	"aggregate",
	"groupBy",
]);

/**
 * Prisma stops a batch when one of its reads fails, then resolves the reads that
 * it skipped with `undefined`. No read returns that. Invalid arguments in one
 * read reject the whole batch before any of it runs.
 */
const wasNotRun = (result: PromiseSettledResult<unknown>) =>
	result.status === "fulfilled"
		? result.value === undefined
		: result.reason instanceof PrismaClientValidationError;

/** Finds the PostgreSQL error code in either form that Prisma reports it. */
const getSqlState = (error: any): string | undefined =>
	(error?.meta?.driverAdapterError ?? error)?.cause?.originalCode;

/** An earlier statement failed, so PostgreSQL refuses this one. */
const TRANSACTION_ABORTED = "25P02";

/**
 * Decides what each caller in a group receives. Once a statement aborts the
 * transaction, the rest of a sibling's read and the scope cleanup fail too.
 * Give those callers the error that caused it, or `Promise.all` could report
 * the consequence instead, depending on the order of the reads.
 */
const settleGroup = (
	results: PromiseSettledResult<unknown>[],
	cleanup: PromiseSettledResult<unknown>,
) => {
	const cause = results.find((result) => {
		const code =
			result.status === "rejected" ? getSqlState(result.reason) : undefined;
		return code && code !== TRANSACTION_ABORTED;
	});
	if (!cause && cleanup.status === "fulfilled") return results;
	return results.map((result) => {
		if (result.status === "rejected") {
			const isConsequence = getSqlState(result.reason) === TRANSACTION_ABORTED;
			return (isConsequence && cause) || result;
		}
		// Never report success when the scope cleanup failed.
		return cleanup.status === "rejected" ? cause ?? cleanup : result;
	});
};

interface ReadGroup {
	scope: QueryScope | null;
	savepoint: InteractiveTransaction[typeof IS_ROLLED_BACK];
	queries: Array<() => Promise<unknown>>;
	results: Promise<PromiseSettledResult<unknown>[]>;
}

// Only the queue tail can admit another read. A write or savepoint closes it
// synchronously, even if the earlier work hasn't reached PostgreSQL yet.
const pendingReads = new Map<string, ReadGroup>();

const runSerialized = async <T>(
	tx: PrismaExecutor,
	transaction: InteractiveTransaction,
	scope: QueryScope | null,
	shareable: boolean,
	query: () => Promise<T>,
): Promise<T> => {
	const { id } = transaction;
	const outer = findActiveQuery(id);
	if (outer && !isEqual(scope, outer.scope)) {
		throw new Error(
			"An extension applied after Yates can't query its own transaction with a different context",
		);
	}
	if (outer) {
		if (outer.shared && !shareable)
			throw new Error("Cannot write inside a shared Yates read group");
		return enqueue(transaction, query);
	}

	const run = async (shared: boolean) => {
		const active = { transactionId: id, scope, ended: false, shared };
		const parents = activeQueries.getStore()?.filter((q) => !q.ended) ?? [];
		try {
			return await activeQueries.run([...parents, active], query);
		} finally {
			active.ended = true;
		}
	};
	if (!shareable)
		return enqueue(transaction, () =>
			scope ? runInScope(tx, scope, () => run(false)) : run(false),
		);

	// The rollback predicate identifies the exact nested transaction, unlike id.
	const savepoint = transaction[IS_ROLLED_BACK];
	let group = pendingReads.get(id);
	if (!group || group.savepoint !== savepoint || !isEqual(group.scope, scope)) {
		const queries: ReadGroup["queries"] = [];
		// Close admission before the queue runs, even if the transaction is busy.
		queueMicrotask(() => {
			if (pendingReads.get(id) === group) pendingReads.delete(id);
		});
		const results = enqueue(transaction, async () => {
			// A rejection must not reset the role while siblings are still reading.
			let settled: PromiseSettledResult<unknown>[] | undefined;
			const dispatch = async () => {
				settled = await Promise.allSettled(queries.map((start) => start()));
				if (settled.length === 1) return;
				// On its own, each of these gets its own result or error.
				for (const [i, result] of settled.entries())
					if (wasNotRun(result))
						[settled[i]] = await Promise.allSettled([queries[i]()]);
			};
			const [cleanup] = await Promise.allSettled([
				scope ? runInScope(tx, scope, dispatch) : dispatch(),
			]);
			if (settled) return settleGroup(settled, cleanup);
			throw (cleanup as PromiseRejectedResult).reason;
		});
		group = { scope, savepoint, queries, results };
		pendingReads.set(id, group);
	}
	const { queries, results } = group;
	// Each resolver has its own async context, even for identical SQL settings.
	const index =
		queries.push(AsyncResource.bind(() => run(queries.length > 1))) - 1;
	const result = (await results)[index];
	if (result.status === "rejected") throw result.reason;
	return result.value as T;
};

export class Yates {
	private databaseScope: string | null = null;

	constructor(private prisma: PrismaClient) {}

	init = async () => {
		await this.ensureDatabaseScope();
		debug("Setting up ability table");
		await this.setupAbilityTable();
	};

	createDatabaseScope = (databaseName: string) => {
		const sanitizedName = sanitizeSlug(databaseName);

		if (sanitizedName.length > 0) {
			return sanitizedName;
		}

		const hash = crypto.createHash("sha256");
		hash.update(databaseName);
		return hash.digest("hex").slice(0, 8);
	};

	getDatabaseScope = () => {
		if (!this.databaseScope) {
			throw new Error(
				"Yates database scope has not been initialised. Ensure setup() has been called before using the client.",
			);
		}

		return this.databaseScope;
	};

	ensureDatabaseScope = async () => {
		if (this.databaseScope) {
			return this.databaseScope;
		}

		const result = await this.prisma.$queryRawUnsafe<
			{ current_database: string }[]
		>("select current_database() as current_database;");

		const currentDatabase = result[0]?.current_database;

		debug("Current database for Yates:", currentDatabase);

		if (!currentDatabase) {
			throw new Error(
				"Failed to determine the current database for scoping Yates roles.",
			);
		}

		this.databaseScope = this.createDatabaseScope(currentDatabase);

		return this.databaseScope;
	};

	/*
	 * This function creates a table used to track the abilities that have been
	 * defined in the system. We can use this to see if an ability needs to be updated.
	 * We can't look up the pg policy table for this, as pg performs formatting on
	 * the expression, making it very hard to check if the two expressions are equivalent.
	 *
	 * We also need to create a schema for this table, as we don't want to pollute the public schema.
	 * If we use the public schema, we could potentially conflict with a user's table and we will
	 * also cause issues for Prisma's migrate tooling, as it will detect a DB drift.
	 */
	setupAbilityTable = () => {
		return this.prisma.$transaction([
			takeLock(this.prisma),
			this.prisma.$executeRawUnsafe(`
				CREATE SCHEMA IF NOT EXISTS _yates;
			`),
			this.prisma.$executeRawUnsafe(`
				CREATE TABLE IF NOT EXISTS _yates._yates_abilities (
					id SERIAL PRIMARY KEY,
					ability_model TEXT NOT NULL,
					ability_name TEXT NOT NULL,
					ability_policy_name TEXT NOT NULL UNIQUE,
					ability_description TEXT NOT NULL,
					ability_operation TEXT NOT NULL,
					ability_expression TEXT NOT NULL,
					created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
					updated_at TIMESTAMP
				);
			`),
			this.prisma.$executeRawUnsafe(`
				CREATE TABLE IF NOT EXISTS _yates._yates_schema_syncs (
					id TEXT PRIMARY KEY,
					manifest_hash TEXT NOT NULL,
					manifest_version TEXT,
					yates_version TEXT,
					app_name TEXT,
					app_version TEXT,
					app_revision TEXT,
					applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
				);
			`),
			this.prisma.$executeRawUnsafe(`
				DO $$
				BEGIN
					IF EXISTS (
						SELECT 1 FROM information_schema.columns
						WHERE table_schema = '_yates'
						AND table_name = '_yates_schema_syncs'
						AND column_name = 'yates_version'
					) AND NOT EXISTS (
						SELECT 1 FROM information_schema.columns
						WHERE table_schema = '_yates'
						AND table_name = '_yates_schema_syncs'
						AND column_name = 'manifest_version'
					) THEN
						ALTER TABLE _yates._yates_schema_syncs RENAME COLUMN yates_version TO manifest_version;
					ELSIF NOT EXISTS (
						SELECT 1 FROM information_schema.columns
						WHERE table_schema = '_yates'
						AND table_name = '_yates_schema_syncs'
						AND column_name = 'manifest_version'
					) THEN
						ALTER TABLE _yates._yates_schema_syncs ADD COLUMN manifest_version TEXT;
					END IF;

					IF NOT EXISTS (
						SELECT 1 FROM information_schema.columns
						WHERE table_schema = '_yates'
						AND table_name = '_yates_schema_syncs'
						AND column_name = 'yates_version'
					) THEN
						ALTER TABLE _yates._yates_schema_syncs ADD COLUMN yates_version TEXT;
					END IF;

					IF NOT EXISTS (
						SELECT 1 FROM information_schema.columns
						WHERE table_schema = '_yates'
						AND table_name = '_yates_schema_syncs'
						AND column_name = 'app_version'
					) THEN
						ALTER TABLE _yates._yates_schema_syncs ADD COLUMN app_version TEXT;
					END IF;

					IF NOT EXISTS (
						SELECT 1 FROM information_schema.columns
						WHERE table_schema = '_yates'
						AND table_name = '_yates_schema_syncs'
						AND column_name = 'app_revision'
					) THEN
						ALTER TABLE _yates._yates_schema_syncs ADD COLUMN app_revision TEXT;
					END IF;
				END
				$$;
			`),
		]);
	};

	createAbilityName = (model: string, ability: string) => {
		const scope = this.getDatabaseScope();

		return sanitizeSlug(
			hashWithPrefix("yates_ability_", `${scope}_${model}_${ability}`),
		);
	};

	createRoleName = (name: string) => {
		const scope = this.getDatabaseScope();

		return sanitizeSlug(hashWithPrefix("yates_role_", `${scope}_${name}`));
	};

	quoteIdentifier = (identifier: string) =>
		`"${identifier.replace(/"/g, '""')}"`;

	enableRowLevelSecurityIfNeeded = async (
		prisma: Pick<PrismaClient, "$executeRawUnsafe" | "$queryRawUnsafe">,
		table: string,
	) => {
		const rlsState = await prisma.$queryRawUnsafe<PgClassRLSState[]>(
			`
				SELECT c.relrowsecurity
				FROM pg_catalog.pg_class c
				JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = 'public'
				AND c.relname = $1
				AND c.relkind IN ('r', 'p')
				LIMIT 1;
			`,
			table,
		);

		if (rlsState[0]?.relrowsecurity) {
			debug("Row level security already enabled for", table);
			return;
		}

		debug("Enabling row level security for", table);
		await prisma.$executeRawUnsafe(
			`ALTER table ${this.quoteIdentifier("public")}.${this.quoteIdentifier(
				table,
			)} enable row level security;`,
		);
	};

	createSetupManifestHash = (manifest: SetupManifest) => {
		const normalizedManifest = {
			abilities: [...manifest.abilities].sort((a, b) =>
				`${a.model}:${a.slug}:${a.operation}:${a.policyName}`.localeCompare(
					`${b.model}:${b.slug}:${b.operation}:${b.policyName}`,
				),
			),
			databaseScope: manifest.databaseScope,
			roles: [...manifest.roles]
				.map((role) => ({
					...role,
					grants: Array.isArray(role.grants)
						? [...role.grants].sort()
						: role.grants,
				}))
				.sort((a, b) => a.roleName.localeCompare(b.roleName)),
			version: SETUP_MANIFEST_VERSION,
		};

		const hash = crypto.createHash("sha256");
		hash.update(JSON.stringify(normalizedManifest));
		return hash.digest("hex");
	};

	createSetupManifest = (
		abilities: Partial<DefaultAbilities>,
		roles: {
			[role: string]: AllAbilities<string, Models>[] | "*";
		},
	) => {
		const manifestAbilities: SetupManifestAbility[] = [];
		for (const model of Object.keys(abilities).sort()) {
			const modelAbilities = abilities[model as keyof typeof abilities];
			if (!modelAbilities) continue;
			for (const slug of Object.keys(modelAbilities).sort()) {
				const ability = modelAbilities[slug as CRUDOperations];
				if (!ability) continue;
				manifestAbilities.push({
					expression: ability.expression?.toString() ?? null,
					model,
					operation: ability.operation,
					policyName: this.createAbilityName(model, slug),
					slug,
				});
			}
		}

		const manifestRoles = Object.keys(roles)
			.sort()
			.map((roleName) => {
				const roleAbilities = roles[roleName];
				const grants: string[] | "*" = Array.isArray(roleAbilities)
					? roleAbilities.map((ability) => {
							if (!ability.model || !ability.slug) {
								throw new Error(
									`Ability for role ${roleName} is missing model or slug`,
								);
							}
							return this.createAbilityName(ability.model, ability.slug);
					  })
					: "*";

				return { grants, roleName };
			});

		return {
			abilities: manifestAbilities,
			databaseScope: this.getDatabaseScope(),
			roles: manifestRoles,
		};
	};

	getSetupManifestId = () => `${this.getDatabaseScope()}:public`;

	getStoredSetupManifestHash = async (
		manifestId: string,
		prisma: PrismaExecutor = this.prisma,
	) => {
		try {
			const rows = await prisma.$queryRawUnsafe<PgYatesSchemaSync[]>(
				`
					SELECT manifest_hash
					FROM _yates._yates_schema_syncs
					WHERE id = $1
					LIMIT 1;
				`,
				manifestId,
			);

			return rows[0]?.manifest_hash ?? null;
		} catch (error) {
			if (isMissingYatesSchemaError(error)) {
				return null;
			}
			throw error;
		}
	};

	upsertSetupManifestHash = (
		manifestId: string,
		manifestHash: string,
		prisma: PrismaExecutor = this.prisma,
		metadata: SetupMetadata = {},
	) =>
		prisma.$executeRawUnsafe(
			`
				INSERT INTO _yates._yates_schema_syncs (id, manifest_hash, manifest_version, yates_version, app_name, app_version, app_revision, applied_at)
				VALUES ($1, $2, $3, $4, $5, $6, $7, now())
				ON CONFLICT (id) DO UPDATE
				SET manifest_hash = EXCLUDED.manifest_hash,
					manifest_version = EXCLUDED.manifest_version,
					yates_version = EXCLUDED.yates_version,
					app_name = EXCLUDED.app_name,
					app_version = EXCLUDED.app_version,
					app_revision = EXCLUDED.app_revision,
					applied_at = now();
			`,
			manifestId,
			manifestHash,
			SETUP_MANIFEST_VERSION,
			YATES_VERSION,
			metadata.appName ?? "yates",
			metadata.appVersion ?? null,
			metadata.appRevision ?? null,
		);

	getDefaultAbilities = (models: Models[]) => {
		const abilities: Partial<DefaultAbilities> = {};
		for (const model of models) {
			abilities[model] = {
				create: {
					description: `Create ${model}`,
					expression: "true",
					operation: "INSERT",
					model: model as any,
					slug: "create",
				},
				read: {
					description: `Read ${model}`,
					expression: "true",
					operation: "SELECT",
					model: model as any,
					slug: "read",
				},
				update: {
					description: `Update ${model}`,
					expression: "true",
					operation: "UPDATE",
					model: model as any,
					slug: "update",
				},
				delete: {
					description: `Delete ${model}`,
					expression: "true",
					operation: "DELETE",
					model: model as any,
					slug: "delete",
				},
			};
		}
		return abilities;
	};

	// This uses client extensions to set the role and context for the current user so that RLS can be applied
	createClient = (getContext: GetContextFn, options: ClientOptions = {}) => {
		const prisma = this.prisma;
		// Set default options
		const { txMaxWait = 30000, txTimeout = 30000 } = options;

		const createRoleName = this.createRoleName.bind(this);
		const runtimeDataModel = this.inspectRunTimeDataModel();

		const getScope = (): QueryScope | null => {
			const ctx = getContext();
			if (ctx === null) {
				return null;
			}

			const { role, context } = ctx;
			const pgRole = createRoleName(role);
			const settings: Record<string, string | number> = {};

			if (context) {
				for (const k of Object.keys(context)) {
					if (!k.match(/^[a-z_\.]+$/)) {
						throw new Error(
							`Context variable "${k}" contains invalid characters. Context variables must only contain lowercase letters, numbers, periods and underscores.`,
						);
					}

					if (
						typeof context[k] !== "number" &&
						typeof context[k] !== "string" &&
						!Array.isArray(context[k])
					) {
						throw new Error(
							`Context variable "${k}" must be a string, number or array. Got ${typeof context[
								k
							]}`,
						);
					}

					if (Array.isArray(context[k])) {
						for (const v of context[k] as unknown[]) {
							if (typeof v !== "string") {
								throw new Error(
									`Context variable "${k}" must be an array of strings. Got ${typeof v}`,
								);
							}
						}
						settings[k] = JSON.stringify(context[k]);
						continue;
					}

					settings[k] = context[k] as string | number;
				}
			}

			return { pgRole, settings };
		};

		const client = prisma.$extends({
			name: "Yates client",
			// Keep the internal methods out of the public client type. Consumers
			// use the typed helper, including callers that retain PrismaClient.
			client: {
				$transaction(this: any, ...params: any[]) {
					const transact = (prisma as any).$transaction;
					if (typeof params[0] !== "function")
						return transact.apply(this, params);
					// Start synchronously so Prisma registers the nested transaction
					// before control returns to its caller.
					return this._createPrismaPromise(
						(parent?: InteractiveTransaction) => {
							const client = Object.create(this, {
								_engine: { value: queueSavepoints(this, parent) },
							});
							return transact.apply(client, params);
						},
					).then();
				},
				async [FIND_MANY_WRITABLE](
					this: any,
					model: string,
					ids: readonly string[],
					args: any,
				): Promise<any> {
					const scope = getScope();
					if (scope === null) {
						throw new Error(
							"findManyWritable requires a Yates context, but getContext() returned null",
						);
					}
					const lockQuery = createWritableLockQuery(
						runtimeDataModel,
						model,
						ids,
					);
					const read = { scope, lockQuery, locked: false };

					// Mark the request so the Yates query extension can lock the rows
					// and add the permitted IDs once, after earlier query extensions.
					// Start immediately: awaiting a lazy thenable would let later reads
					// join the group before this writable check reaches the queue.
					const rows = await this._createPrismaPromise((transaction: unknown) =>
						this._request({
							action: "findMany",
							args,
							clientMethod: `${model}.findMany`,
							dataPath: [],
							jsModelName: model,
							model: this[model].$name,
							transaction,
							[WRITABLE_READ]: read,
						}),
					).then();
					if (!read.locked) {
						throw new Error(
							"findManyWritable: a query extension returned rows without checking them",
						);
					}
					return rows;
				},
			} as Record<never, never>,
			query: {
				$allModels: {
					$allOperations: async function runOperation(params) {
						const { model, args, query, operation } = params;
						if (!model) {
							// If the model is not defined, we can't apply RLS
							// This can occur when you are making a call with Prisma's $queryRaw method
							return (query as any)(args);
						}

						const requestParams = (params as any).__internalParams;
						const isInteractive = requestParams?.transaction?.kind === "itx";
						const read = requestParams?.[WRITABLE_READ];
						const scope: QueryScope | null = read ? read.scope : getScope();

						const runInTransaction = (transaction: InteractiveTransaction) => {
							if (read && findActiveQuery(transaction.id)) {
								// Its savepoint could undo queries that the extension overlaps
								throw new Error(
									"findManyWritable can't run inside another query on the same transaction. Apply the extension that calls it before Yates",
								);
							}
							const txClient = (prisma as any)._createItxClient(transaction);
							const findRows = async (rowArgs: any, hooks: object) => {
								const request = { ...requestParams, ...hooks, transaction };
								const rows = await (query as any)(rowArgs, request);
								// Prisma applies result extensions with the final arguments
								requestParams.args = request.args;
								return rows;
							};
							// An extension applied after Yates can write or open a savepoint
							// inside this read, so siblings must not share its connection.
							const shareable =
								!read &&
								readOperations.has(operation) &&
								transaction[OPENED_BY]?._extensions
									?.getAllQueryCallbacks?.(requestParams.jsModelName, operation)
									?.at(-1) === runOperation;
							return runSerialized(
								txClient,
								transaction,
								scope,
								shareable,
								async () =>
									read
										? lockAndRead(txClient, read, args, findRows)
										: query(args),
							);
						};

						// If the context is null, the middleware is explicitly skipped
						if (scope === null) {
							return isInteractive
								? runInTransaction(requestParams.transaction)
								: query(args);
						}

						const { pgRole, settings } = scope;

						try {
							if (isInteractive) {
								return await runInTransaction(requestParams.transaction);
							}

							return await prisma.$transaction(
								async (tx) => {
									if (read) {
										return await (tx as any)._createPrismaPromise(
											runInTransaction,
										);
									}

									await tx.$executeRawUnsafe(`SET LOCAL ROLE ${pgRole}`);
									for (const [key, value] of toPairs(settings)) {
										await tx.$executeRaw`SELECT set_config(${key}, ${value.toString()}, true);`;
									}

									// Execute the captured request inside this transaction without re-running
									// any query extensions that ran before Yates.
									return await (tx as any)._createPrismaPromise(
										(transaction: unknown) =>
											(prisma as any)._executeRequest({
												...requestParams,
												transaction,
											}),
									);
								},
								{
									maxWait: txMaxWait,
									timeout: txTimeout,
								},
							);
						} catch (e: any) {
							if (
								e.message?.includes(
									"new row violates row-level security policy for table",
								)
							) {
								throw new Error(
									`You do not have permission to perform this action: ${model}.${operation}(...)`,
								);
							}

							throw e;
						}
					},
				},
			},
		});

		return client;
	};

	setRLS = async <ContextKeys extends string, YModel extends Models>(
		prisma: PrismaExecutor,
		table: string,
		roleName: string,
		slug: string,
		ability: Ability<ContextKeys, YModel>,
		resolvedExpression: ResolvedSetupAbilityExpression,
	) => {
		const { operation, expression: rawExpression, description } = ability;
		if (!rawExpression) {
			throw new Error("Expression must be defined for RLS abilities");
		}
		const { abilityExpression, policyExpression } = resolvedExpression;

		// The caller holds the setup transaction lock, so keep this work on the
		// caller's transaction client instead of opening a nested transaction.
		const policyName = roleName;
		const quotedPolicyName = this.quoteIdentifier(policyName);
		const quotedRoleName = this.quoteIdentifier(roleName);
		const quotedTableName = `${this.quoteIdentifier(
			"public",
		)}.${this.quoteIdentifier(table)}`;
		const existingAbilities: PgYatesAbility[] = await prisma.$queryRaw`
				select * from _yates._yates_abilities where ability_model = ${table} and ability_policy_name = ${policyName}
			`;
		const existingAbility = existingAbilities[0];

		let shouldUpdateAbilityTable = false;

		// IF RLS doesn't exist or expression is different, set RLS
		if (!existingAbility) {
			debug("Creating RLS policy for", roleName, "on", table, "for", operation);

			// If the operation is an insert or update, we need to use a different syntax as the "WITH CHECK" expression is used.
			if (operation === "INSERT") {
				await prisma.$queryRawUnsafe(`
					CREATE POLICY ${quotedPolicyName} ON ${quotedTableName} FOR ${operation} TO ${quotedRoleName} WITH CHECK (${policyExpression});
				`);
			} else {
				await prisma.$queryRawUnsafe(`
					CREATE POLICY ${quotedPolicyName} ON ${quotedTableName} FOR ${operation} TO ${quotedRoleName} USING (${policyExpression});
				`);
			}
			shouldUpdateAbilityTable = true;
		} else if (existingAbility.ability_expression !== abilityExpression) {
			debug("Updating RLS policy for", roleName, "on", table, "for", operation);
			if (operation === "INSERT") {
				await prisma.$queryRawUnsafe(`
					ALTER POLICY ${quotedPolicyName} ON ${quotedTableName} TO ${quotedRoleName} WITH CHECK (${policyExpression});
				`);
			} else {
				await prisma.$queryRawUnsafe(`
					ALTER POLICY ${quotedPolicyName} ON ${quotedTableName} TO ${quotedRoleName} USING (${policyExpression});
				`);
			}
			shouldUpdateAbilityTable = true;
		}

		if (shouldUpdateAbilityTable) {
			await upsertAbility(prisma, {
				ability_model: table,
				ability_name: slug,
				ability_policy_name: policyName,
				ability_description: description ?? "",
				ability_operation: operation,
				// We store the string representation of the expression so that
				// we can compare it later without having to recompute the SQL
				ability_expression: abilityExpression,
			});
		}
	};

	prepareSetup = async <
		ContextKeys extends string,
		YModels extends Models,
		K extends CustomAbilities = CustomAbilities,
		T = DefaultAbilities<ContextKeys, YModels> & K,
	>({
		customAbilities,
		getRoles,
	}: {
		customAbilities?: Partial<K>;
		getRoles: (abilities: T) => {
			[role: string]: AllAbilities<ContextKeys, YModels>[] | "*";
		};
	}) => {
		await this.ensureDatabaseScope();

		const runtimeDataModel = this.inspectRunTimeDataModel();
		const models = Object.keys(runtimeDataModel.models).map(
			(m) => runtimeDataModel.models[m].dbName || m,
		) as Models[];
		if (customAbilities) {
			const diff = difference(Object.keys(customAbilities), models);
			if (diff.length) {
				throw new Error(
					`Invalid models in custom abilities: ${diff.join(", ")}`,
				);
			}
		}
		const defaultAbilities = this.getDefaultAbilities(models);
		const abilities: Partial<DefaultAbilities> = cloneDeep(defaultAbilities);
		for (const model of models) {
			if (customAbilities?.[model]) {
				for (const ability in customAbilities[model]) {
					const operation =
						// biome-ignore lint/style/noNonNullAssertion: TODO fix this
						customAbilities[model]![ability as CRUDOperations]?.operation;
					if (!operation) continue;
					// biome-ignore lint/style/noNonNullAssertion: TODO fix this
					abilities[model]![ability as CRUDOperations] = {
						// biome-ignore lint/style/noNonNullAssertion: TODO fix this
						...customAbilities[model]![ability],
						operation,
						model: model as any,
						slug: ability,
					};
				}
			}
		}

		const roles = getRoles(abilities as T);
		const setupManifest = this.createSetupManifest(
			abilities,
			roles as { [role: string]: AllAbilities<string, Models>[] | "*" },
		);
		const setupManifestHash = this.createSetupManifestHash(setupManifest);
		const setupManifestId = this.getSetupManifestId();

		return {
			abilities,
			defaultAbilities,
			roles,
			setupManifest,
			setupManifestHash,
			setupManifestId,
		};
	};

	validateSetup = async <
		ContextKeys extends string,
		YModels extends Models,
		K extends CustomAbilities = CustomAbilities,
		T = DefaultAbilities<ContextKeys, YModels> & K,
	>({
		customAbilities,
		getRoles,
	}: {
		customAbilities?: Partial<K>;
		getRoles: (abilities: T) => {
			[role: string]: AllAbilities<ContextKeys, YModels>[] | "*";
		};
	}): Promise<SetupValidationResult> => {
		const { setupManifestHash, setupManifestId } = await this.prepareSetup<
			ContextKeys,
			YModels,
			K,
			T
		>({ customAbilities, getRoles });
		const storedManifestHash =
			await this.getStoredSetupManifestHash(setupManifestId);

		if (storedManifestHash !== setupManifestHash) {
			throw new YatesSetupManifestMismatchError(
				setupManifestId,
				setupManifestHash,
				storedManifestHash,
			);
		}

		return {
			actualHash: storedManifestHash,
			expectedHash: setupManifestHash,
			manifestId: setupManifestId,
		};
	};

	resolveSetupAbilityExpressions = async (
		abilities: Partial<DefaultAbilities>,
	) => {
		const resolvedSetupAbilityExpressions: Record<
			string,
			ResolvedSetupAbilityExpression
		> = {};
		for (const model in abilities) {
			for (const slug in abilities[model as keyof typeof abilities]) {
				const ability =
					// biome-ignore lint/style/noNonNullAssertion: TODO fix this
					abilities[model as keyof typeof abilities]![slug as CRUDOperations];
				if (!ability.expression) {
					continue;
				}

				const roleName = this.createAbilityName(model, slug);
				resolvedSetupAbilityExpressions[roleName] = {
					abilityExpression: ability.expression.toString(),
					policyExpression: await expressionToSQL(
						ability.expression as any,
						model,
					),
				};
			}
		}
		return resolvedSetupAbilityExpressions;
	};

	createRoles = async <
		ContextKeys extends string,
		YModels extends Models,
		K extends CustomAbilities = CustomAbilities,
		T = DefaultAbilities<ContextKeys, YModels> & K,
	>({
		customAbilities,
		getRoles,
		metadata,
		options = {},
	}: {
		customAbilities?: Partial<K>;
		getRoles: (abilities: T) => {
			[role: string]: AllAbilities<ContextKeys, YModels>[] | "*";
		};
		metadata?: SetupMetadata;
		options?: ClientOptions;
	}) => {
		const { txMaxWait = 30000, txTimeout = 30000 } = options;
		const {
			abilities,
			defaultAbilities,
			roles,
			setupManifestHash,
			setupManifestId,
		} = await this.prepareSetup<ContextKeys, YModels, K, T>({
			customAbilities,
			getRoles,
		});

		if (
			(await this.getStoredSetupManifestHash(setupManifestId)) ===
			setupManifestHash
		) {
			debug("Yates setup manifest unchanged; skipping role reconciliation");
			return;
		}

		const resolvedSetupAbilityExpressions =
			await this.resolveSetupAbilityExpressions(abilities);

		await this.prisma.$transaction(
			async (tx) => {
				const prisma = tx as PrismaExecutor;
				await takeLock(prisma);

				if (
					(await this.getStoredSetupManifestHash(setupManifestId, prisma)) ===
					setupManifestHash
				) {
					debug(
						"Yates setup manifest unchanged after acquiring lock; skipping role reconciliation",
					);
					return;
				}

				await this.reconcileRoles({
					abilities,
					defaultAbilities,
					prisma,
					resolvedSetupAbilityExpressions,
					roles,
				});
				await this.upsertSetupManifestHash(
					setupManifestId,
					setupManifestHash,
					prisma,
					metadata,
				);
			},
			{ maxWait: txMaxWait, timeout: txTimeout },
		);
	};

	reconcileRoles = async <ContextKeys extends string, YModels extends Models>({
		abilities,
		defaultAbilities,
		prisma,
		resolvedSetupAbilityExpressions,
		roles,
	}: {
		abilities: Partial<DefaultAbilities>;
		defaultAbilities: Partial<DefaultAbilities>;
		prisma: PrismaExecutor;
		resolvedSetupAbilityExpressions: Record<
			string,
			ResolvedSetupAbilityExpression
		>;
		roles: {
			[role: string]: AllAbilities<ContextKeys, YModels>[] | "*";
		};
	}) => {
		const pgRoles: PgRole[] = await prisma.$queryRawUnsafe(`
			select rolname::text as rolname
			from pg_catalog.pg_roles
			where rolname like 'yates%'
		`);
		const existingAbilities: PgYatesAbility[] = await prisma.$queryRawUnsafe(`
			select * from _yates._yates_abilities;
		`);

		// If this a first time setup, we may need to import existing abilities from
		// the pg_policies table into the new abilities lookup table.
		if (existingAbilities.length === 0) {
			debug('No existing abilities found, importing from "pg_policies" table');
			const pgPolicies: PgPolicy[] = await prisma.$queryRawUnsafe(`
				select
					policyname::text as policyname,
					tablename::text as tablename,
					cmd::text as cmd,
					qual::text as qual,
					with_check::text as with_check
				from pg_catalog.pg_policies
				where policyname like 'yates%'
			`);

			if (pgPolicies.length) {
				const migratedAbilities = pgPolicies.map((policy) => ({
					ability_model: policy.tablename,
					ability_name: policy.policyname,
					ability_policy_name: policy.policyname,
					ability_description: "",
					ability_operation: policy.cmd,
					ability_expression: policy.qual ?? policy.with_check ?? "",
				}));

				for (const migratedAbility of migratedAbilities) {
					await upsertAbility(prisma, migratedAbility);
				}

				existingAbilities.push(...(migratedAbilities as PgYatesAbility[]));
			}
		}

		// For each of the models and abilities, create a role and a corresponding RLS policy
		// We can then mix & match these roles to create a user's permissions by granting them to a user role (like SUPER_ADMIN)
		for (const model in abilities) {
			const table = model;

			await this.enableRowLevelSecurityIfNeeded(prisma, table);

			for (const slug in abilities[model as keyof typeof abilities]) {
				const ability =
					// biome-ignore lint/style/noNonNullAssertion: TODO fix this
					abilities[model as keyof typeof abilities]![slug as CRUDOperations];

				if (!VALID_OPERATIONS.includes(ability.operation)) {
					throw new Error(`Invalid operation: ${ability.operation}`);
				}

				const roleName = this.createAbilityName(model, slug);

				// Check if role already exists
				if (
					pgRoles.find((role: { rolname: string }) => role.rolname === roleName)
				) {
					debug("Role already exists", roleName, model, slug);
				} else {
					await prisma.$executeRawUnsafe(`
						do
						$$
						begin
						if not exists (select * from pg_catalog.pg_roles where rolname = '${roleName}') then 
							create role ${roleName};
						end if;
						end
						$$
						;
					`);
					await prisma.$executeRawUnsafe(`
						GRANT ${ability.operation} ON ${this.quoteIdentifier(
							"public",
						)}.${this.quoteIdentifier(table)} TO ${this.quoteIdentifier(
							roleName,
						)};
					`);
				}

				if (ability.expression) {
					const resolvedExpression = resolvedSetupAbilityExpressions[roleName];
					if (!resolvedExpression) {
						throw new Error(
							`Missing resolved expression for ${model}.${slug} (${roleName})`,
						);
					}
					await this.setRLS(
						prisma,
						table,
						roleName,
						slug,
						ability as any,
						resolvedExpression,
					);
				}
			}
		}

		const grantedAbilities = new Set<string>();
		const revokedAbilities = new Set<string>();

		// For each of the given roles, create a role in the database and grant it the relevant permissions.
		// By defining each permission as a seperate role, we can GRANT them to the user role here, re-using them.
		// It's not possible to dynamically GRANT these to a shared user role, as the GRANT is not isolated per transaction and leads to broken permissions.
		for (const key in roles) {
			const role = this.createRoleName(key);
			await prisma.$executeRawUnsafe(`
				do
				$$
				begin
				if not exists (select * from pg_catalog.pg_roles where rolname = '${role}') then 
					create role ${role};
				end if;
				end
				$$
				;
			`);

			const wildCardAbilities = flatMap(
				defaultAbilities,
				(model, modelName) => {
					return map(model, (_params, slug) => {
						return this.createAbilityName(modelName, slug);
					});
				},
			);
			const roleAbilities = roles[key];
			const rlsRoles =
				roleAbilities === "*"
					? wildCardAbilities
					: roleAbilities.map((ability) =>
							// biome-ignore lint/style/noNonNullAssertion: TODO fix this
							this.createAbilityName(ability.model!, ability.slug!),
					  );

			debug(
				"Setting up role",
				key,
				role,
				"with abilities",
				rlsRoles.join(", "),
			);

			// Note: We need to GRANT all on schema public so that we can resolve relation queries with prisma, as they will sometimes use a join table.
			// This is not ideal, but because we are using RLS, it's not a security risk. Any table with RLS also needs a corresponding policy for the role to have access.
			await prisma.$executeRawUnsafe(
				`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role};`,
			);
			await prisma.$executeRawUnsafe(`
					GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role};
				`);
			await prisma.$executeRawUnsafe(`
					GRANT ALL ON SCHEMA public TO ${role};
				`);
			await prisma.$queryRawUnsafe(`GRANT ${rlsRoles.join(", ")} TO ${role}`);

			for (const name of rlsRoles) grantedAbilities.add(name);

			// Cleanup any old roles that aren't included in the new roles
			const userRoles: Array<{ oid: number; rolename: string }> =
				await prisma.$queryRawUnsafe(`
				WITH RECURSIVE cte AS (
					SELECT oid FROM pg_roles where rolname = '${role}'
					UNION ALL
					SELECT m.roleid
					FROM   cte
					JOIN   pg_auth_members m ON m.member = cte.oid
					)
				SELECT oid, oid::regrole::text AS rolename FROM cte where oid::regrole::text != '${role}'; 
		`);

			const oldRoles = userRoles
				.filter(({ rolename }) => !rlsRoles.includes(rolename))
				.map(({ rolename }) => rolename);

			if (oldRoles.length) {
				// Now revoke old roles from the user role
				debug("Revoking old roles", key, role, oldRoles.join(", "));
				await prisma.$executeRawUnsafe(
					`REVOKE ${oldRoles.join(", ")} FROM ${role}`,
				);
				for (const name of oldRoles) revokedAbilities.add(name);
			}
		}

		// An ability can be shared or move between roles in this migration.
		// Revoke each membership above, but only retire policies after all grants.
		const retired = [...revokedAbilities].filter(
			(name) => !grantedAbilities.has(name),
		);
		if (!retired.length) return;

		const policies = await prisma.$queryRawUnsafe<
			Array<{ policyname: string; tablename: string }>
		>(
			`SELECT policyname::text, tablename::text
			FROM pg_catalog.pg_policies
			WHERE schemaname = 'public' AND policyname = ANY($1::text[])`,
			retired,
		);
		for (const { policyname, tablename } of policies) {
			await prisma.$executeRawUnsafe(
				`DROP POLICY ${this.quoteIdentifier(
					policyname,
				)} ON "public".${this.quoteIdentifier(tablename)}`,
			);
		}
		await prisma.$executeRawUnsafe(
			"DELETE FROM _yates._yates_abilities WHERE ability_policy_name = ANY($1::text[])",
			retired,
		);
	};

	inspectDBRoles = async (role: string) => {
		await this.ensureDatabaseScope();
		const hashedRoleName = this.createRoleName(role);

		// Load all policies for the role
		const roles = await this.prisma.$queryRawUnsafe<
			{
				tablename: string;
				policyname: string;
				cmd: string;
				policy_roles: string[];
				matched_role: string[];
			}[]
		>(`
        WITH RECURSIVE role_tree AS(
            --Start from your role
            SELECT 
                r.oid,
                    r.rolname
            FROM pg_roles r
            WHERE r.rolname = '${hashedRoleName}'

            UNION

            --Walk "upwards": all parent roles granted to it
            SELECT 
                parent.oid,
                    parent.rolname
            FROM pg_auth_members m
            JOIN role_tree rt
            ON m.member = rt.oid
            JOIN pg_roles parent
            ON parent.oid = m.roleid
                )
                SELECT
                p.tablename,
                    p.policyname,
                    p.cmd,
                    p.roles:: text[]          AS policy_roles,
                        rt.rolname                  AS matched_role
        FROM pg_policies p
        JOIN role_tree rt
                ON(
                    p.roles IS NULL
            OR array_length(p.roles, 1) = 0
            OR rt.rolname = ANY(p.roles:: text[])
                )
        WHERE p.schemaname = 'public'
        ORDER BY p.policyname, matched_role;
        `);

		return roles;
	};

	inspectRunTimeDataModel = (): RuntimeDataModel => {
		// See https://github.com/prisma/prisma/discussions/14777
		// We are reaching into the prisma internals to get the data model.
		// This is a bit sketchy, but we can get the internal type definition from the runtime library
		// and there is even a test case in prisma that checks that this value is exported
		// See https://github.com/prisma/prisma/blob/5.1.0/packages/client/tests/functional/extensions/pdp.ts#L51
		// This is a private API, so not much we can do about the cast
		const runtimeDataModel = (this.prisma as any)
			._runtimeDataModel as RuntimeDataModel;

		return runtimeDataModel;
	};
}

/**
 * Applies Yates roles, grants and row-level security policies. Run this from
 * an explicit deployment/migration step, not from normal application startup.
 **/
export const migrateYates = async <
	ContextKeys extends string = string,
	YModels extends Models = Models,
	K extends CustomAbilities<ContextKeys, YModels> = CustomAbilities<
		ContextKeys,
		YModels
	>,
>(
	params: SetupMigrationParams<ContextKeys, YModels, K>,
) => {
	const start = performance.now();

	const { prisma, customAbilities, getRoles, metadata } = params;
	const yates = new Yates(prisma);
	await yates.init();
	await yates.createRoles<ContextKeys, YModels, K>({
		customAbilities,
		getRoles,
		metadata,
		options: params.options,
	});

	debug("Migration completed in", performance.now() - start, "ms");
};

/**
 * Validates that the database has already had the current Yates manifest
 * applied. This is safe for runtime startup because it does not create,
 * alter, grant, revoke or drop database authorization state.
 **/
export const validateYatesSetup = async <
	ContextKeys extends string = string,
	YModels extends Models = Models,
	K extends CustomAbilities<ContextKeys, YModels> = CustomAbilities<
		ContextKeys,
		YModels
	>,
>(
	params: SetupMigrationParams<ContextKeys, YModels, K>,
) => {
	const { prisma, customAbilities, getRoles } = params;
	const yates = new Yates(prisma);
	return yates.validateSetup<ContextKeys, YModels, K>({
		customAbilities,
		getRoles,
	});
};

/**
 * Creates an extended client that sets contextual parameters and user role on
 * every query. Unlike setup(), this validates that migration already happened
 * instead of mutating database authorization state during app startup.
 **/
export const createYatesClient = async <
	ContextKeys extends string = string,
	YModels extends Models = Models,
	K extends CustomAbilities<ContextKeys, YModels> = CustomAbilities<
		ContextKeys,
		YModels
	>,
>(
	params: SetupParams<ContextKeys, YModels, K>,
) => {
	const { prisma, customAbilities, getRoles, getContext } = params;
	const yates = new Yates(prisma);
	await yates.validateSetup<ContextKeys, YModels, K>({
		customAbilities,
		getRoles,
	});
	const client = yates.createClient(getContext, params.options);

	return client;
};

/**
 * Creates an extended client that sets contextual parameters and user role on every query.
 *
 * This remains backwards compatible: it applies/migrates Yates database state
 * before returning the runtime client. For application startup, prefer running
 * migrateYates() in an explicit deploy step and createYatesClient() at runtime.
 **/
export const setup = async <
	ContextKeys extends string = string,
	YModels extends Models = Models,
	K extends CustomAbilities<ContextKeys, YModels> = CustomAbilities<
		ContextKeys,
		YModels
	>,
>(
	params: SetupParams<ContextKeys, YModels, K>,
) => {
	const start = performance.now();

	await migrateYates(params);
	const { prisma, getContext } = params;
	const yates = new Yates(prisma);
	await yates.ensureDatabaseScope();
	const client = yates.createClient(getContext, params.options);

	debug("Setup completed in", performance.now() - start, "ms");

	return client;
};
