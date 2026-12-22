import { AsyncLocalStorage, AsyncResource } from "async_hooks";
import { v4 as uuid } from "uuid";
import { findManyWritable, setup } from "../../src";
import {
	createPrismaClient,
	createSecondaryPrismaClient,
} from "../helpers/prisma-client";

/** Queries sent while this is set have no Yates context. */
const unscoped = new AsyncLocalStorage<boolean>();

/** A base client with a `user.findMany` extension, which runs before Yates. */
const createExtendedClient = (findMany: (params: any) => Promise<any>) =>
	createPrismaClient().$extends({
		query: { user: { findMany } },
	}) as unknown as ReturnType<typeof createPrismaClient>;

/**
 * A role that can read users in `readable`, update users in `writable` and read
 * posts that aren't titled "hidden".
 */
const createScopedClient = async (
	{ readable, writable }: { readable: string[]; writable: string[] },
	prisma = createPrismaClient(),
) => {
	const role = `USER_${uuid()}`;
	const session = { active: true, readable };

	const client = await setup({
		prisma,
		customAbilities: {
			User: {
				readListed: {
					description: "Read listed users",
					operation: "SELECT",
					expression: (_client, _row, context) => ({
						id: { in: context("test.readable") as unknown as string[] },
					}),
				},
				updateListed: {
					description: "Update listed users",
					operation: "UPDATE",
					expression: (_client, _row, context) => ({
						id: { in: context("test.writable") as unknown as string[] },
					}),
				},
			},
			Post: {
				readVisible: {
					description: "Read visible posts",
					operation: "SELECT",
					expression: "title <> 'hidden'",
				},
			},
		},
		getRoles(abilities) {
			return {
				[role]: [
					abilities.User.readListed,
					abilities.User.updateListed,
					abilities.Post.readVisible,
				],
			};
		},
		getContext: () =>
			session.active && !unscoped.getStore()
				? {
						role,
						context: {
							"test.readable": session.readable,
							"test.writable": writable,
						},
				  }
				: null,
	});

	return { client, session };
};

describe("findManyWritable", () => {
	const admin = createPrismaClient();
	const createUser = (name: string) =>
		admin.user.create({
			data: {
				email: `${uuid()}@example.com`,
				name,
				posts: { create: [{ title: `Post by ${name}` }, { title: "hidden" }] },
			},
		});

	it("should only return rows that pass both the SELECT and UPDATE policies", async () => {
		const both = await createUser("both");
		const readOnly = await createUser("readOnly");
		const writeOnly = await createUser("writeOnly");
		const neither = await createUser("neither");
		const ids = [both.id, readOnly.id, writeOnly.id, neither.id];
		const { client } = await createScopedClient({
			readable: [both.id, readOnly.id],
			writable: [both.id, writeOnly.id],
		});

		// A normal read still returns the row that can't be updated
		const readable = await client.user.findMany({
			where: { id: { in: ids } },
			orderBy: { name: "asc" },
		});
		expect(readable).toEqual([both, readOnly]);

		const writable = await findManyWritable(client, "user", [...ids, both.id], {
			select: { id: true, posts: { select: { title: true } } },
		});
		expect(writable).toEqual([
			{ id: both.id, posts: [{ title: "Post by both" }] },
		]);
	});

	it("should match what the role can really update", async () => {
		const allowed = await createUser("allowed");
		const denied = await createUser("denied");
		const { client } = await createScopedClient({
			readable: [allowed.id, denied.id],
			writable: [allowed.id],
		});

		for (const { id } of [allowed, denied]) {
			const rows = await findManyWritable(client, "user", [id], {});
			const { count } = await client.user.updateMany({
				where: { id },
				data: { name: "changed" },
			});
			expect(rows).toHaveLength(count);
		}
	});

	const traceQueries = () => {
		const statements: string[] = [];
		const prisma = createPrismaClient({
			log: [{ emit: "event", level: "query" }],
		});
		(prisma as any).$on("query", ({ query }: { query: string }) =>
			statements.push(query),
		);
		return { prisma, statements };
	};

	it("should not write to the rows", async () => {
		const user = await createUser("unchanged");
		const { prisma, statements } = traceQueries();
		const { client } = await createScopedClient(
			{ readable: [user.id], writable: [user.id] },
			prisma,
		);
		statements.length = 0;

		expect(await findManyWritable(client, "user", [user.id], {})).toEqual([
			user,
		]);

		expect(statements.some((sql) => sql.includes("FOR NO KEY UPDATE"))).toBe(
			true,
		);
		expect(
			statements.filter((sql) => /^\s*(INSERT|UPDATE|DELETE)/i.test(sql)),
		).toEqual([]);
		expect(
			await admin.user.findUniqueOrThrow({ where: { id: user.id } }),
		).toEqual(user);
	});

	it("skips the second database read when no requested row is writable", async () => {
		const user = await createUser("readable");
		const { prisma, statements } = traceQueries();
		const { client } = await createScopedClient(
			{ readable: [user.id], writable: [] },
			prisma,
		);
		const findMany = jest.fn(({ query }) => query({ take: 1 }));
		const extended = client.$extends({ query: { user: { findMany } } });

		statements.length = 0;
		expect(await findManyWritable(extended, "user", [user.id], {})).toEqual([]);
		expect(findMany).toHaveBeenCalledTimes(1);
		expect(
			statements.filter((sql) => sql.includes('FROM "public"."User"')),
		).toEqual([expect.stringContaining("FOR NO KEY UPDATE")]);
	});

	it("should apply findMany arguments to the writable rows", async () => {
		const denied = await createUser("a");
		const first = await createUser("b");
		const second = await createUser("c");
		const filtered = await createUser("d");
		const ids = [denied.id, first.id, second.id, filtered.id];
		const { client } = await createScopedClient({
			readable: ids,
			writable: [first.id, second.id, filtered.id],
		});

		const args = {
			where: { OR: [{ name: "a" }, { name: "b" }, { name: "c" }] },
			orderBy: { name: "asc" as const },
			select: { name: true },
		};
		expect(
			await findManyWritable(client, "user", ids, { ...args, take: 1 }),
		).toEqual([{ name: "b" }]);
		expect(
			await findManyWritable(client, "user", ids, { ...args, skip: 1 }),
		).toEqual([{ name: "c" }]);
		// An empty OR matches nothing, and AND doesn't have to be a list
		for (const where of [{ OR: [] }, { AND: { name: "a" } }]) {
			expect(await findManyWritable(client, "user", ids, { where })).toEqual(
				[],
			);
		}
	});

	it("should not return writable rows that were not requested", async () => {
		const requested = await createUser("requested");
		const other = await createUser("other");
		const ids = [requested.id, other.id];
		const { client } = await createScopedClient({
			readable: ids,
			writable: ids,
		});

		expect(
			await findManyWritable(client, "user", [requested.id], {
				where: { id: { in: ids } },
			}),
		).toEqual([requested]);
		expect(await findManyWritable(client, "user", [], {})).toEqual([]);
		expect(
			await findManyWritable(client, "user", ["') OR true --", '{"a"}'], {}),
		).toEqual([]);
	});

	it("should run client extensions applied before and after Yates", async () => {
		const user = await createUser("extended");
		const filters: unknown[] = [];
		const { client } = await createScopedClient(
			{ readable: [user.id], writable: [user.id] },
			createExtendedClient(({ args, query }) => {
				filters.push(args.where);
				return query({
					...args,
					where: { AND: [args.where, { name: "extended" }] },
				});
			}),
		);
		const extended = client.$extends({
			result: {
				user: {
					label: {
						needs: { name: true },
						compute: ({ name }) => `User ${name}`,
					},
				},
			},
		});

		const where = { email: user.email };
		const [row] = await findManyWritable(extended, "user", [user.id], {
			where,
			select: { label: true },
		});
		expect(row.label).toBe("User extended");
		// Wrapping the caller's filters must not duplicate the ID list.
		expect(filters).toEqual([where]);
	});

	it("should reuse the caller's transaction and hold the lock until it ends", async () => {
		const user = await createUser("before");
		const { client } = await createScopedClient({
			readable: [user.id],
			writable: [user.id],
		});
		const updateElsewhere = () =>
			admin.$transaction([
				admin.$executeRaw`SET LOCAL lock_timeout = '200ms'`,
				admin.user.update({ where: { id: user.id }, data: { name: "after" } }),
			]);

		await client.$transaction(async (tx) => {
			const currentUser = () => tx.$queryRaw`SELECT current_user::text`;
			const roleBefore = await currentUser();

			const rows = await findManyWritable(tx, "user", [user.id], {});
			expect(rows).toEqual([user]);

			expect(await currentUser()).toEqual(roleBefore);
			await expect(updateElsewhere()).rejects.toThrow(/lock timeout/i);
		});

		await updateElsewhere();
	});

	it("should need a Yates scope, and keep the one that it started with", async () => {
		const user = await createUser("unscoped");
		const { client, session } = await createScopedClient({
			readable: [user.id],
			writable: [user.id],
		});

		const pending = findManyWritable(client, "user", [user.id], {});
		session.readable = [];
		expect(await pending).toEqual([user]);

		session.active = false;
		await expect(
			findManyWritable(client, "user", [user.id], {}),
		).rejects.toThrow("getContext() returned null");
		await expect(
			findManyWritable(admin, "user", [user.id], {}),
		).rejects.toThrow("requires a client created by Yates");
	});

	it("should reject models without a string ID", async () => {
		const { client } = await createScopedClient({ readable: [], writable: [] });

		await expect(
			// @ts-expect-error Post has an integer ID
			findManyWritable(client, "post", ["1"], {}),
		).rejects.toThrow('Post must have a String "id" field');
		await expect(
			// @ts-expect-error This model doesn't exist
			findManyWritable(client, "unknown", ["1"], {}),
		).rejects.toThrow('unknown model "unknown"');
	});

	it("should support mapped names and a custom client output path", async () => {
		const prisma = createSecondaryPrismaClient();
		const role = `USER_${uuid()}`;
		const client = await setup({
			prisma: prisma as ReturnType<typeof createPrismaClient>,
			getRoles: ({ users }: any) => ({ [role]: [users.read, users.update] }),
			getContext: () => ({ role }),
		});
		const user = await prisma.user.create({
			data: { email: `${uuid()}@example.com` },
		});

		expect(
			await findManyWritable(
				client as unknown as typeof prisma,
				"user",
				[user.id],
				{},
			),
		).toEqual([user]);
	});

	it("should keep the scope of overlapping queries on one transaction", async () => {
		const writable = await createUser("writable");
		const readOnly = await createUser("readOnly");
		const ids = [writable.id, readOnly.id];
		const { client } = await createScopedClient({
			readable: ids,
			writable: [writable.id],
		});
		const args = { where: { id: { in: ids } }, include: { posts: true } };

		const results = await client.$transaction(async (tx) => {
			// Middleware binds its client to the transaction like this
			const bound: typeof tx = await (tx as any)._createPrismaPromise(
				async (transaction: unknown) =>
					(client as any)._createItxClient(transaction),
			);
			const read = async () => await tx.user.findMany(args);
			return Promise.all([
				read(),
				findManyWritable(tx, "user", ids, args),
				findManyWritable(bound, "user", [readOnly.id], args),
				// These start while another query is running
				tx.$queryRaw`SELECT 1`.then(read),
				unscoped.run(true, () => tx.$queryRaw`SELECT 1`.then(read)),
			]);
		});

		// Each user has one visible post, and one that needs a missing scope
		expect(
			results.map((users) => users.map(({ posts }) => posts.length)),
		).toEqual([[1, 1], [1], [], [1, 1], [2, 2]]);
	});

	it("should keep the transaction and overlapping writes when it fails", async () => {
		const user = await createUser("before");
		const { client } = await createScopedClient(
			{ readable: [user.id], writable: [user.id] },
			createExtendedClient(async ({ args, query }) => {
				await query(args);
				throw new Error("rejected by an extension");
			}),
		);

		await client.$transaction(async (tx) => {
			expect(
				await Promise.allSettled([
					findManyWritable(tx, "user", [user.id], {}),
					tx.user.update({ where: { id: user.id }, data: { name: "after" } }),
					// PostgreSQL doesn't accept this character
					findManyWritable(tx, "user", ["\0"], {}),
				]),
			).toMatchObject([
				{ reason: { message: "rejected by an extension" } },
				{ status: "fulfilled" },
				{ reason: { message: expect.stringContaining("invalid byte") } },
			]);
			expect(await tx.post.count({ where: { authorId: user.id } })).toBe(1);
		});

		expect(
			await admin.user.findUniqueOrThrow({ where: { id: user.id } }),
		).toEqual({ ...user, name: "after" });
	});

	it("should let concurrent transactions check and then update a row", async () => {
		const { id } = await createUser("");
		const { client } = await createScopedClient({
			readable: [id],
			writable: [id],
		});
		const append = (letter: string) =>
			client.$transaction(async (tx) => {
				const [{ name }] = await findManyWritable(tx, "user", [id], {});
				// Leave time for the other transaction to make its check
				await new Promise((resolve) => setTimeout(resolve, 100));
				await tx.user.update({ where: { id }, data: { name: name + letter } });
			});

		await Promise.all([append("a"), append("b")]);
		const { name } = await admin.user.findUniqueOrThrow({ where: { id } });
		expect(["ab", "ba"]).toContain(name);
	});

	it("should let extensions applied after Yates query the same transaction", async () => {
		const { id } = await createUser("nested");
		const { client, session } = await createScopedClient({
			readable: [id],
			writable: [id],
		});
		const operations: unknown[] = [];
		let countUsers = async () => 0;
		const extended = client.$extends({
			query: {
				async $allOperations({ operation, args, query, ...params }) {
					operations.push([operation, args.where]);
					const { transaction } = (params as any).__internalParams;
					const tx = (client as any)._createItxClient(transaction);
					countUsers = AsyncResource.bind(async () => await tx.user.count());
					expect(await countUsers()).toBe(1);
					expect(await client.$transaction((t) => t.user.count())).toBe(1);
					session.readable = [];
					await expect(countUsers()).rejects.toThrow("different context");
					session.readable = [id];
					return query(args);
				},
			},
		});

		await extended.$transaction(async (tx) => {
			expect(
				await findManyWritable(tx, "user", [id], {
					select: { posts: { select: { title: true } } },
				}),
			).toEqual([{ posts: [{ title: "Post by nested" }] }]);
			expect(await tx.user.findMany({ where: { id } })).toHaveLength(1);
			// The extension's async context outlives its query, but not its scope
			expect(await countUsers()).toBe(1);
		});
		// The statements that Yates runs itself aren't visible to the extension
		expect(operations).toEqual([
			["findMany", { AND: [{ id: { in: [id] } }] }],
			["findMany", { id }],
		]);
	});

	it("should reject calls from inside a query on the same transaction", async () => {
		const forwarded = await createUser("before");
		const sibling = await createUser("before");
		const ids = [forwarded.id, sibling.id];
		const { client } = await createScopedClient({
			readable: ids,
			writable: ids,
		});
		const extended = client.$extends({
			query: {
				user: {
					async update({ args, query, ...params }) {
						const { transaction } = (params as any).__internalParams;
						const tx = (client as any)._createItxClient(transaction);
						// If this ran, its failure would undo both of the updates
						const [read, write, result] = await Promise.allSettled([
							findManyWritable(tx as typeof client, "user", ["\0"], {}),
							tx.user.update({ ...args, where: { id: sibling.id } }),
							query(args),
						]);
						expect(read).toMatchObject({
							reason: { message: expect.stringContaining("inside another") },
						});
						if (write.status === "rejected") throw write.reason;
						if (result.status === "rejected") throw result.reason;
						return result.value;
					},
				},
			},
		});

		await extended.$transaction((tx) =>
			tx.user.update({
				where: { id: forwarded.id },
				data: { name: "after" },
			}),
		);
		expect(
			await admin.user.count({ where: { id: { in: ids }, name: "after" } }),
		).toBe(2);
	});

	describe.each([
		["a standalone read", false],
		["an interactive transaction", true],
	])("with extensions applied after Yates in %s", (_name, interactive) => {
		it("should omit the source of a computed field", async () => {
			const user = await createUser("omitted");
			const { client } = await createScopedClient({
				readable: [user.id],
				writable: [user.id],
			});
			const extended = client.$extends({
				result: {
					user: {
						label: {
							needs: { name: true },
							compute: (row) => `User ${row.name}`,
						},
					},
				},
				query: {
					user: {
						findMany: ({ args, query }) =>
							query({ ...args, omit: { name: true } }),
					},
				},
			});

			const rows = await (interactive
				? extended.$transaction((tx) =>
						findManyWritable(tx, "user", [user.id], {}),
				  )
				: findManyWritable(extended, "user", [user.id], {}));
			expect(rows).toMatchObject([{ id: user.id, label: "User omitted" }]);
			expect(rows[0]).not.toHaveProperty("name");
		});

		it("should only return the rows that it locked", async () => {
			const user = await createUser("writable");
			const readOnly = await createUser("readOnly");
			const notRequested = await createUser("notRequested");
			const { client } = await createScopedClient({
				readable: [user.id, readOnly.id, notRequested.id],
				writable: [user.id, notRequested.id],
			});
			const read = (
				findMany: (params: any) => Promise<any>,
				ids = [user.id, readOnly.id],
			) => {
				const extended = client.$extends({ query: { user: { findMany } } });
				return interactive
					? extended.$transaction((tx) => findManyWritable(tx, "user", ids, {}))
					: findManyWritable(extended, "user", ids, {});
			};

			// The permitted IDs still apply when an extension replaces the filters
			for (const where of [{}, { AND: { id: { not: "" } } }]) {
				expect(
					await read(({ args, query }) => query({ ...args, where })),
				).toEqual([user]);
			}
			const edit = (row: any) => Object.assign(row, { name: "edited" });
			expect(
				await read(async ({ args, query }) => (await query(args)).map(edit)),
			).toEqual([{ ...user, name: "edited" }]);

			for (const findMany of [
				async () => [],
				async () => [user],
				async ({ args, query }) => [...(await query(args)), readOnly],
				async ({ args, query }) => [...(await query(args)), notRequested],
				async ({ args, query }) => {
					const rows = await query(args);
					Object.assign(rows[0], readOnly);
					return rows;
				},
				async ({ args, query }) => (await query(args)) && [user],
			] as ((params: any) => Promise<any>)[]) {
				await expect(read(findMany)).rejects.toThrow(
					"returned rows without checking them",
				);
			}
			// The row count still matches when the same object is returned twice.
			await expect(
				read(
					async ({ args, query }) => Array(2).fill((await query(args))[0]),
					[user.id, notRequested.id],
				),
			).rejects.toThrow("returned rows without checking them");
		});
	});

	it("should reject rows that an extension returns without a query", async () => {
		const user = await createUser("cached");
		const { client } = await createScopedClient(
			{ readable: [user.id], writable: [] },
			createExtendedClient(async () => [user]),
		);

		await expect(
			findManyWritable(client, "user", [user.id], {}),
		).rejects.toThrow("returned rows without checking them");
	});
});
