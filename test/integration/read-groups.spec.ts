import { AsyncLocalStorage } from "async_hooks";
import { v4 as uuid } from "uuid";
import { findManyWritable, setup } from "../../src";
import { createPrismaClient } from "../helpers/prisma-client";

const fixture = async () => {
	const admin = createPrismaClient();
	const ids = Array.from({ length: 100 }, () => uuid());
	await admin.user.createMany({
		data: ids.map((id) => ({ id, email: `${id}@example.com`, name: "before" })),
	});
	const sql: string[] = [];
	const prisma = createPrismaClient({
		log: [{ emit: "event", level: "query" }],
	});
	(prisma as any).$on("query", ({ query }: { query: string }) =>
		sql.push(query),
	);
	const role = `USER_${uuid()}`;
	const request = new AsyncLocalStorage<{
		hidden: string;
		tag?: string;
		limited?: boolean;
	} | null>();
	const client = await setup({
		prisma,
		customAbilities: {
			User: {
				visible: {
					description: "Everyone except one user",
					operation: "SELECT",
					expression: `id <> current_setting('test.hidden', true) AND (
						id IS DISTINCT FROM current_setting('test.slow', true)
						OR pg_sleep(5)::text = ''
					)`,
				},
			},
		},
		getRoles: ({ User, Post }) => ({
			[role]: [User.visible, User.update, Post.read],
			[`${role}_limited`]: [Post.read],
		}),
		getContext: () =>
			request.getStore() === null
				? null
				: {
						role: request.getStore()?.limited ? `${role}_limited` : role,
						context: { "test.hidden": request.getStore()?.hidden ?? ids[99] },
				  },
	});
	sql.length = 0;
	return { client, prisma, request, sql, ids };
};

describe("interactive read groups", () => {
	it.each([true, false])(
		"batches 100 findUnique requests with scope enabled: %s",
		async (scoped) => {
			const { client, sql, ids, request } = await fixture();
			const rows = await request.run(scoped ? { hidden: uuid() } : null, () =>
				client.$transaction((tx) =>
					Promise.all(
						ids.map((id) =>
							tx.user.findUnique({ where: { id }, select: { id: true } }),
						),
					),
				),
			);
			expect(rows).toEqual(ids.map((id) => ({ id })));
			expect(sql.filter((s) => s.includes('FROM "public"."User"')).length).toBe(
				1,
			);
			for (const command of ["SET LOCAL ROLE", "RESET ROLE"])
				expect(sql.filter((s) => s.includes(command)).length).toBe(
					scoped ? 1 : 0,
				);
			expect(sql.filter((s) => s.includes("set_config")).length).toBe(
				scoped ? 2 : 0,
			);
		},
	);
	it.each([
		["shares a scope between adjacent reads", false, 3],
		["runs each read alone with a later extension", true, 4],
	])(
		"separates changing settings and bypass: %s",
		async (_name, extend, roles) => {
			const { client, request, ids, sql } = await fixture();
			const seen: string[] = [];
			const extended = client.$extends({
				query: {
					user: {
						async findUnique({ args, query }) {
							seen.push(request.getStore()?.tag ?? "bypass");
							return query(args);
						},
					},
				},
			});
			const reader = extend ? extended : client;
			const rows = await reader.$transaction((tx) => {
				const read = (hidden: string | null, tag: string) =>
					request.run(
						hidden ? { hidden, tag } : null,
						async () =>
							await tx.user.findUnique({
								where: { id: ids[0] },
								select: { id: true },
							}),
					);
				return Promise.all([
					read(ids[0], "first"),
					read(ids[0], "second"),
					read(ids[1], "other"),
					read(null, ""),
					read(ids[0], "last"),
				]);
			});
			// Each extension call keeps its caller's async context
			expect(seen).toEqual(
				extend ? ["first", "second", "other", "bypass", "last"] : [],
			);
			expect(rows).toEqual([null, null, { id: ids[0] }, { id: ids[0] }, null]);
			expect(sql.filter((s) => s.includes("SET LOCAL ROLE")).length).toBe(
				roles,
			);
		},
	);
	it("separates roles even when their settings match", async () => {
		const { client, ids, request } = await fixture();
		const result = await client.$transaction((tx) => {
			const read = (limited: boolean) =>
				request.run(
					{ hidden: ids[99], limited },
					async () =>
						await tx.user.findUnique({
							where: { id: ids[0] },
							select: { id: true },
						}),
				);
			return Promise.all([read(false), read(true), read(false)]);
		});
		expect(result).toEqual([{ id: ids[0] }, null, { id: ids[0] }]);
	});
	it("keeps fluent relation reads batched", async () => {
		const { client, ids, sql } = await fixture();
		const admin = createPrismaClient();
		const authors = ids.slice(0, 10);
		await admin.post.createMany({
			data: authors.map((authorId) => ({ authorId, title: authorId })),
		});
		const rows = await client.$transaction((tx) =>
			Promise.all(
				authors.map((id) =>
					tx.user
						.findUniqueOrThrow({ where: { id } })
						.posts({ select: { title: true } }),
				),
			),
		);
		expect(rows).toEqual(authors.map((title) => [{ title }]));
		expect(sql.filter((s) => s.includes('FROM "public"."Post"'))).toHaveLength(
			1,
		);
	});
	it("lets a later extension write and open savepoints during concurrent reads", async () => {
		const { client, ids, sql } = await fixture();
		const [discarded, kept, plain] = ids;
		const update = (tx: any, id: string) =>
			tx.user.update({ where: { id }, data: { name: "after" } });
		let transaction: any;
		const extended = client.$extends({
			query: {
				user: {
					async findUnique({ args, query }) {
						const row = await query(args);
						if (args.where.id === kept) {
							await update(transaction, kept);
						} else {
							// Rolling back this savepoint must leave the sibling's write intact.
							await expect(
								transaction.$transaction(async (nested: any) => {
									await update(nested, discarded);
									throw new Error("discard");
								}),
							).rejects.toThrow("discard");
						}
						return row;
					},
				},
			},
		});
		const names = await extended.$transaction(async (tx) => {
			transaction = tx;
			const read = (id: string) => tx.user.findUnique({ where: { id } });
			const rows = await Promise.all([read(discarded), read(kept)]);
			// An operation that the extension doesn't handle still shares a scope
			sql.length = 0;
			await Promise.all(
				[1, 2].map(() => tx.user.findMany({ where: { id: plain } })),
			);
			return rows.map((row) => row?.name);
		});
		expect(names).toEqual(["before", "before"]);
		expect(sql.filter((s) => s.includes("SET LOCAL ROLE"))).toHaveLength(1);
		const saved = await Promise.all(
			[discarded, kept].map((id) => client.user.findUnique({ where: { id } })),
		);
		expect(saved.map((row) => row?.name)).toEqual(["before", "after"]);
	});
	it.each([
		[
			"write",
			(tx: any, id: string) =>
				tx.user.update({ where: { id }, data: { name: "changed" } }),
		],
		["savepoint", (tx: any) => tx.$transaction(async () => {})],
	])("still rejects a %s from inside a shared scope", async (_name, enter) => {
		const { client, prisma, ids } = await fixture();
		let transaction: any;
		let entered: Promise<unknown> | undefined;
		// Yates can't see a query listener, but it runs inside the read
		(prisma as any).$on("query", ({ query }: { query: string }) => {
			if (transaction && !entered && query.includes('FROM "public"."User"'))
				entered = enter(transaction, ids[0]).catch((error: Error) => error);
		});
		const rows = await client.$transaction(async (tx) => {
			transaction = tx;
			return Promise.all(
				ids
					.slice(0, 2)
					.map((id) =>
						tx.user.findMany({ where: { id }, select: { id: true } }),
					),
			);
		});
		expect(rows).toEqual([[{ id: ids[0] }], [{ id: ids[1] }]]);
		expect(await entered).toMatchObject({
			message: expect.stringContaining("shared Yates read group"),
		});
		const row = await client.user.findUnique({ where: { id: ids[0] } });
		expect(row?.name).toBe("before");
	});
	describe.each([
		["an invalid value", "\0", /invalid byte sequence/],
		["a statement timeout", undefined, /statement timeout/],
	])("when %s aborts the transaction", (_name, invalid, message) => {
		it.each([0, 1, 2])(
			"reports that error to every caller from position %i",
			async (position) => {
				const { client, ids } = await fixture();
				const [id, slow] = ids;
				const read = <T>(settle: (reads: Promise<unknown>[]) => Promise<T>) =>
					client.$transaction(async (tx) => {
						await tx.$executeRaw`SELECT
							set_config('test.slow', ${slow}, true),
							set_config('statement_timeout', '500ms', true)`;
						const reads: Promise<unknown>[] = [
							tx.user.findUnique({ where: { id } }),
							// Its second statement runs after the other reads start
							tx.user.findUnique({ where: { id }, include: { posts: true } }),
						];
						const failure = tx.user.findMany({
							where: { id: invalid ?? slow },
						});
						reads.splice(position, 0, failure);
						return settle(reads);
					});

				await expect(read((reads) => Promise.all(reads))).rejects.toThrow(
					message,
				);
				const results = await read((reads) => Promise.allSettled(reads));
				expect(results).toHaveLength(3);
				for (const result of results)
					expect(result).toMatchObject({
						status: "rejected",
						reason: { message: expect.stringMatching(message) },
					});
			},
		);
	});
	it.each([true, false])(
		"doesn't blame an unrelated failure for the abort with scope enabled: %s",
		async (scoped) => {
			const { client, request, ids } = await fixture();
			const results = await request.run(
				scoped ? { hidden: ids[99] } : null,
				() =>
					client.$transaction((tx) =>
						Promise.allSettled([
							tx.user.findUniqueOrThrow({ where: { id: uuid() } }),
							tx.user.findMany({ where: { id: "\0" } }),
							tx.user.findMany({ where: { id: ids[0] } }),
						]),
					),
			);
			const failure = {
				status: "rejected",
				reason: { message: expect.stringMatching(/invalid byte sequence/) },
			};
			expect(results).toMatchObject([
				{ status: "rejected", reason: { code: "P2025" } },
				failure,
				failure,
			]);
		},
	);
	it.each([true, false])(
		"runs the reads that Prisma skips when another one fails with scope enabled: %s",
		async (scoped) => {
			const { client, request, ids, sql } = await fixture();
			const [id, hidden] = ids;
			const select = { id: true };
			const results = await request.run(scoped ? { hidden } : null, () =>
				client.$transaction((tx) =>
					Promise.allSettled([
						tx.user.findFirstOrThrow({ where: { id: uuid() } }),
						tx.user.findMany({ where: { id }, select }),
						tx.user.findMany({ where: { id: hidden }, select }),
						tx.user.count({ where: { id } }),
						tx.user.findUniqueOrThrow({ where: { id: uuid() } }).posts(),
						tx.user.findUniqueOrThrow({ where: { id } }).posts(),
					]),
				),
			);
			const missing = { status: "rejected", reason: { code: "P2025" } };
			expect(results).toMatchObject([
				missing,
				{ status: "fulfilled", value: [{ id }] },
				{ status: "fulfilled", value: scoped ? [] : [{ id: hidden }] },
				{ status: "fulfilled", value: 1 },
				missing,
				{ status: "fulfilled", value: [] },
			]);
			expect(sql.filter((s) => s.includes("SET LOCAL ROLE"))).toHaveLength(
				scoped ? 1 : 0,
			);
		},
	);
	it("keeps invalid arguments from failing the other reads", async () => {
		const { client, ids } = await fixture();
		const where = { id: ids[0] };
		const results = await client.$transaction((tx) =>
			Promise.allSettled([
				tx.user.findMany({ where: { unknown: 1 } as any }),
				tx.user.findMany({ where, select: { id: true } }),
			]),
		);
		expect(results).toMatchObject([
			{ status: "rejected", reason: { name: "PrismaClientValidationError" } },
			{ status: "fulfilled", value: [where] },
		]);
	});
	it("rolls back a nested write after grouped reads without undoing the parent", async () => {
		const { client, ids, sql } = await fixture();
		await client.$transaction(async (outer) => {
			await outer.user.update({
				where: { id: ids[0] },
				data: { name: "outer" },
			});
			await expect(
				outer.$transaction(async (inner) => {
					await inner.user.update({
						where: { id: ids[1] },
						data: { name: "inner" },
					});
					sql.length = 0;
					const rows = await Promise.all(
						ids
							.slice(0, 2)
							.map((id) => inner.user.findUniqueOrThrow({ where: { id } })),
					);
					expect(rows.map((row) => row.name)).toEqual(["outer", "inner"]);
					expect(sql.filter((s) => s.includes("SET LOCAL ROLE"))).toHaveLength(
						1,
					);
					throw new Error("rollback inner");
				}),
			).rejects.toThrow("rollback inner");
		});
		const rows = await Promise.all(
			ids
				.slice(0, 2)
				.map((id) => client.user.findUniqueOrThrow({ where: { id } })),
		);
		expect(rows.map((row) => row.name)).toEqual(["outer", "before"]);
	});
	it("does not group across writes or writable checks", async () => {
		const { client, ids, sql } = await fixture();
		const where = { id: ids[0] };
		await client.$transaction(async (tx) => {
			const read = () =>
				tx.user.findUniqueOrThrow({ where }).then((row) => row.name);
			const before = read();
			const update = tx.user.update({ where, data: { name: "after" } }).then();
			const after = read();
			expect(await Promise.all([before, update, after])).toEqual([
				"before",
				expect.objectContaining({ name: "after" }),
				"after",
			]);
			sql.length = 0;
			await Promise.all([
				read(),
				findManyWritable(tx, "user", [where.id], {}),
				read(),
			]);
			expect(sql.filter((s) => s.includes("SET LOCAL ROLE")).length).toBe(3);
		});
	});
	it("waits for a sibling's later statements before cleanup when a read rejects", async () => {
		const { client, ids, sql } = await fixture();
		const results = await client.$transaction((tx) =>
			Promise.allSettled([
				tx.user.findUniqueOrThrow({ where: { id: uuid() } }),
				tx.user.findMany({
					where: { id: ids[0] },
					select: { id: true, posts: true },
				}),
			]),
		);
		expect(results).toMatchObject([
			{ status: "rejected", reason: { code: "P2025" } },
			{ status: "fulfilled", value: [{ id: ids[0], posts: [] }] },
		]);
		const resets = sql.flatMap((s, i) => (s.includes("RESET ROLE") ? [i] : []));
		const relation = sql.findIndex((s) => s.includes('FROM "public"."Post"'));
		expect(relation).toBeGreaterThan(-1);
		expect(resets).toEqual([expect.any(Number)]);
		expect(resets[0]).toBeGreaterThan(relation);
	});
});
