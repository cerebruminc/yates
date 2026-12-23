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
					expression: `id <> current_setting('test.hidden', true)`,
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
	return { client, request, sql, ids };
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
	it("keeps each caller's async context and separates changing settings and bypass", async () => {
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
		const rows = await extended.$transaction((tx) => {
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
		expect(seen).toEqual(["first", "second", "other", "bypass", "last"]);
		expect(rows).toEqual([null, null, { id: ids[0] }, { id: ids[0] }, null]);
		expect(sql.filter((s) => s.includes("SET LOCAL ROLE")).length).toBe(3);
	});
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
	it("rejects reentrant writes and savepoints while sharing a scope", async () => {
		const { client, ids } = await fixture();
		let enter: () => Promise<unknown>;
		const extended = client.$extends({
			query: {
				user: {
					async findUnique({ args, query }) {
						if (args.where.id === ids[0]) await enter();
						return query(args);
					},
				},
			},
		});
		await extended.$transaction(async (tx) => {
			for (const operation of [
				() =>
					tx.user.update({ where: { id: ids[0] }, data: { name: "changed" } }),
				() => tx.$transaction(async () => {}),
			]) {
				enter = operation;
				const results = await Promise.allSettled(
					ids.slice(0, 2).map((id) => tx.user.findUnique({ where: { id } })),
				);
				expect(results[0]).toMatchObject({
					status: "rejected",
					reason: {
						message: expect.stringContaining("shared Yates read group"),
					},
				});
				expect(results[1]).toMatchObject({
					status: "fulfilled",
					value: { id: ids[1] },
				});
			}
		});
	});
	it("retains the original database error when scope cleanup also fails", async () => {
		const { client, ids } = await fixture();
		await expect(
			client.$transaction((tx) =>
				Promise.all([
					tx.user.findMany({ where: { id: "\0" } }),
					tx.user.findUnique({ where: { id: ids[1] } }),
				]),
			),
		).rejects.toThrow(/invalid byte/i);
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
	it("waits for a delayed restricted read before cleanup even when a sibling rejects", async () => {
		const { client, ids, sql } = await fixture();
		const extended = client.$extends({
			query: {
				user: {
					async findUnique({ args, query }) {
						if (args.where.id === ids[0]) throw new Error("early failure");
						await new Promise((resolve) => setImmediate(resolve));
						return query(args);
					},
				},
			},
		});
		const results = await extended.$transaction((tx) =>
			Promise.allSettled(
				[ids[0], ids[99]].map((id) => tx.user.findUnique({ where: { id } })),
			),
		);
		expect(results).toEqual([
			{ status: "rejected", reason: new Error("early failure") },
			{ status: "fulfilled", value: null },
		]);
		expect(sql.filter((s) => s.includes("RESET ROLE")).length).toBe(1);
	});
});
