import { v4 as uuid } from "uuid";
import { findManyWritable, setup } from "../../src";
import { createPrismaClient } from "../helpers/prisma-client";

/** A role that can read users in `readable` and update users in `writable`. */
const createScopedClient = async (
	{ readable, writable }: { readable: string[]; writable: string[] },
	prisma = createPrismaClient(),
) => {
	const role = `USER_${uuid()}`;
	const session = { active: true };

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
		},
		getRoles(abilities) {
			return {
				[role]: [
					abilities.User.readListed,
					abilities.User.updateListed,
					abilities.Post.read,
				],
			};
		},
		getContext: () =>
			session.active
				? {
						role,
						context: { "test.readable": readable, "test.writable": writable },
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
				posts: { create: { title: `Post by ${name}` } },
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

	it("should not write to the rows", async () => {
		const user = await createUser("unchanged");
		const statements: string[] = [];
		const prisma = createPrismaClient({
			log: [{ emit: "event", level: "query" }],
		});
		(prisma as any).$on("query", ({ query }: { query: string }) =>
			statements.push(query),
		);
		const { client } = await createScopedClient(
			{ readable: [user.id], writable: [user.id] },
			prisma,
		);
		statements.length = 0;

		expect(await findManyWritable(client, "user", [user.id], {})).toEqual([
			user,
		]);

		expect(statements.some((sql) => sql.includes("FOR SHARE"))).toBe(true);
		expect(
			statements.filter((sql) => /^\s*(INSERT|UPDATE|DELETE)/i.test(sql)),
		).toEqual([]);
		expect(
			await admin.user.findUniqueOrThrow({ where: { id: user.id } }),
		).toEqual(user);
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
		const operations: string[] = [];
		const prisma = createPrismaClient().$extends({
			query: {
				user: {
					findMany({ args, query }) {
						operations.push("findMany");
						return query(args);
					},
				},
			},
		});
		const { client } = await createScopedClient(
			{ readable: [user.id], writable: [user.id] },
			prisma as unknown as ReturnType<typeof createPrismaClient>,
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

		const [row] = await findManyWritable(extended, "user", [user.id], {
			select: { label: true },
		});
		expect(row.label).toBe("User extended");
		expect(operations).toEqual(["findMany"]);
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

	it("should throw instead of reading without a Yates scope", async () => {
		const user = await createUser("unscoped");
		const { client, session } = await createScopedClient({
			readable: [user.id],
			writable: [user.id],
		});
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
});
