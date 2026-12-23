// Run from a built checkout against disposable, migrated test databases only.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { buildSchema, execute, parse } = require("graphql");
const { setup } = require("../dist");
const { createPrismaClient } = require("../dist/prisma-client");

const schema = buildSchema(`
 type Query { users: [User!]! }
 type User { id: ID!, posts: [Post!]! }
 type Post { title: String! }
`);
const document = parse("{ users { id posts { title } } }");

async function benchmark() {
	assert(
		process.env.BENCHMARK_DATABASE_URL,
		"Set BENCHMARK_DATABASE_URL to a disposable test database",
	);
	const prisma = createPrismaClient(
		{ log: [{ emit: "event", level: "query" }] },
		process.env.BENCHMARK_DATABASE_URL,
	);
	const sql = [];
	prisma.$on("query", (event) => sql.push(event.query));
	const ids = Array.from({ length: 100 }, () => randomUUID()).sort();
	const role = `bench_${randomUUID()}`;
	let scoped = true;
	try {
		await prisma.user.createMany({
			data: ids.map((id) => ({ id, email: `${id}@example.com` })),
		});
		await prisma.post.createMany({
			data: ids.map((id) => ({ authorId: id, title: id })),
		});
		const client = await setup({
			prisma,
			getRoles: ({ User, Post }) => ({ [role]: [User.read, Post.read] }),
			getContext: () =>
				scoped ? { role, context: { "bench.request": "read" } } : null,
		});
		const lookup = (tx) =>
			Promise.all(
				ids.map((id) =>
					tx.user.findUnique({ where: { id }, select: { id: true } }),
				),
			);
		// Mirror generated GraphQL relation resolvers: one fluent lookup per parent.
		const graph = async (tx) => {
			const result = await execute({
				schema,
				document,
				rootValue: {
					async users() {
						const users = await tx.user.findMany({
							where: { id: { in: ids } },
							select: { id: true },
							orderBy: { id: "asc" },
						});
						return users.map(({ id }) => ({
							id,
							posts: async () =>
								tx.user.findUniqueOrThrow({ where: { id } }).posts(),
						}));
					},
				},
			});
			if (result.errors) throw result.errors[0];
			return result.data.users;
		};
		for (const [name, run, interactive, withRole] of [
			["lookup", lookup, true, true],
			["bypass", lookup, true, false],
			["graphql", graph, true, true],
			["standalone", graph, false, true],
		]) {
			scoped = withRole;
			const times = [];
			const counts = new Set();
			for (let n = -3; n < 20; n++) {
				sql.length = 0;
				const start = performance.now();
				const rows = await (interactive
					? client.$transaction(run, { timeout: 30000 })
					: run(client));
				const elapsed = performance.now() - start;
				assert.deepEqual(
					rows.map((row) => row.id),
					ids,
				);
				if (run === graph)
					assert.deepEqual(
						rows.map((row) => row.posts.map((post) => post.title)),
						ids.map((id) => [id]),
					);
				if (n >= 0) {
					times.push(elapsed);
					counts.add(
						`${sql.filter((s) => s.includes('FROM "public".')).length}/${
							sql.length
						}`,
					);
				}
			}
			times.sort((a, b) => a - b);
			const percentile = (p) =>
				times[Math.ceil(times.length * p) - 1].toFixed(2);
			console.log({
				name,
				readsOverStatements: [...counts],
				medianMs: percentile(0.5),
				p95Ms: percentile(0.95),
			});
		}
	} finally {
		await prisma.$disconnect();
	}
}
benchmark().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
