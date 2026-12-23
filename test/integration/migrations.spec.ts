import { createHash } from "crypto";
import { PrismaClient } from "@prisma/client";
import { v4 as uuid } from "uuid";
import { Yates, migrateYates, setup } from "../../src";
import { createPrismaClient } from "../helpers/prisma-client";

let adminClient: PrismaClient;

beforeAll(async () => {
	adminClient = createPrismaClient();
});

describe("migrations", () => {
	it("should be able to add an ability to an existing role", async () => {
		const initial = createPrismaClient();

		const role = `USER_${uuid()}`;

		const client = await setup({
			prisma: initial,
			getRoles(abilities) {
				return {
					[role]: [abilities.Post.read],
				};
			},
			getContext: () => ({
				role,
			}),
		});

		// Check that the role cannot create a post
		await expect(
			client.post.create({
				data: {
					title: `Test post from ${role}`,
				},
			}),
		).rejects.toThrow();

		// Setup again, this time with the `create` ability
		await setup({
			prisma: initial,
			getRoles(abilities) {
				return {
					[role]: [abilities.Post.read, abilities.Post.create],
				};
			},
			getContext: () => ({
				role,
			}),
		});

		// Check that you can now create a post
		const post = await client.post.create({
			data: {
				title: `Test post from ${role}`,
			},
		});

		expect(post.id).toBeDefined();
	});

	it("moves a default ability to a wildcard role processed later", async () => {
		const writer = uuid();
		const admin = uuid();
		let role = writer;
		const client = await setup({
			prisma: adminClient,
			getRoles: ({ Post }) => ({ [writer]: [Post.read, Post.create] }),
			getContext: () => ({ role }),
		});
		const create = () => client.post.create({ data: { title: "Migration" } });
		await expect(create()).resolves.toHaveProperty("id");

		await migrateYates({
			prisma: adminClient,
			getRoles: ({ Post }) => ({
				[writer]: [Post.read],
				[admin]: "*",
			}),
		});

		await expect(create()).rejects.toThrow();
		role = admin;
		await expect(create()).resolves.toHaveProperty("id");
	});

	it("revokes a role's access without dropping another role's shared policy", async () => {
		const reader = uuid();
		const editor = uuid();
		let role = editor;
		const readPublished = {
			operation: "SELECT",
			expression: "published",
		} as const;
		const client = await setup({
			prisma: adminClient,
			customAbilities: {
				Post: {
					readPublished,
					readDrafts: { ...readPublished, expression: "NOT published" },
				},
			},
			getRoles: ({ Post }) => ({
				[editor]: [Post.create, Post.readPublished, Post.readDrafts],
				[reader]: [Post.readPublished],
			}),
			getContext: () => ({ role }),
		});
		const post = await adminClient.post.create({
			data: { title: "Shared", published: true },
		});
		const read = () => client.post.findUnique({ where: { id: post.id } });
		expect(await read()).toEqual(post);

		await migrateYates({
			prisma: adminClient,
			customAbilities: { Post: { readPublished } },
			getRoles: ({ Post }) => ({
				[editor]: [Post.create],
				[reader]: [Post.readPublished],
			}),
		});

		expect(await read()).toBeNull();
		role = reader;
		expect(await read()).toEqual(post);

		const yates = new Yates(adminClient);
		await yates.ensureDatabaseScope();
		const shared = yates.createAbilityName("Post", "readPublished");
		const retired = yates.createAbilityName("Post", "readDrafts");
		const policies = await adminClient.$queryRaw`
			SELECT policyname FROM pg_policies
			WHERE schemaname = 'public' AND policyname IN (${shared}, ${retired})
		`;
		const abilities = await adminClient.$queryRaw`
			SELECT ability_policy_name FROM _yates._yates_abilities
			WHERE ability_policy_name IN (${shared}, ${retired})
		`;
		expect(policies).toEqual([{ policyname: shared }]);
		expect(abilities).toEqual([{ ability_policy_name: shared }]);
	});

	it("restores a missing policy and ability row on a manifest upgrade", async () => {
		const role = uuid();
		const params = {
			prisma: adminClient,
			getRoles: () => ({ [role]: "*" as const }),
		};
		const client = await setup({ ...params, getContext: () => ({ role }) });
		const post = await adminClient.post.create({ data: { title: "Recovery" } });
		const read = () => client.post.findUnique({ where: { id: post.id } });
		const yates = new Yates(adminClient);
		const { setupManifest, setupManifestId } = await yates.prepareSetup(params);
		const policy = yates.createAbilityName("Post", "read");

		// A single wildcard role and the default abilities are already in v1 hash order.
		const oldHash = createHash("sha256")
			.update(JSON.stringify({ ...setupManifest, version: "1" }))
			.digest("hex");
		// Version 1 removed the policy and its metadata while retaining the grant.
		await adminClient.$executeRawUnsafe(
			`DROP POLICY ${policy} ON public."Post"`,
		);
		await adminClient.$executeRaw`
			DELETE FROM _yates._yates_abilities WHERE ability_policy_name = ${policy}
		`;
		await adminClient.$executeRaw`
			UPDATE _yates._yates_schema_syncs SET manifest_version = '1', manifest_hash = ${oldHash}
			WHERE id = ${setupManifestId}
		`;
		expect(await read()).toBeNull();

		await migrateYates(params);
		expect(await read()).toEqual(post);
		const restored = await adminClient.$queryRaw`
			SELECT ability_name FROM _yates._yates_abilities WHERE ability_policy_name = ${policy}
		`;
		expect(restored).toEqual([{ ability_name: "read" }]);
	});

	it("should be able to update a custom ability", async () => {
		const initial = createPrismaClient();

		const role = `USER_${uuid()}`;

		const client = await setup({
			prisma: initial,
			customAbilities: {
				Post: {
					readWithTitle_fa0xC: {
						description: "Read posts with a special title",
						operation: "SELECT",
						expression: "title = 'Special title'",
					},
				},
			},
			getRoles(abilities) {
				return {
					[role]: [abilities.Post.readWithTitle_fa0xC],
				};
			},
			getContext: () => ({
				role,
			}),
		});

		const titleString = "Normal title";
		// Check that you can't read this post
		const post = await adminClient.post.create({
			data: {
				title: "Normal title",
			},
		});

		const result1 = await client.post.findUnique({
			where: {
				id: post.id,
			},
		});

		expect(result1).toBeNull();

		// Setup again, this time with an updated custom ability
		await setup({
			prisma: initial,
			customAbilities: {
				Post: {
					readWithTitle: {
						description: "Read posts with a special title",
						operation: "SELECT",
						expression: `title = '${titleString}'`,
					},
				},
			},
			getRoles(abilities) {
				return {
					[role]: [abilities.Post.readWithTitle],
				};
			},
			getContext: () => ({
				role,
			}),
		});

		// Check that the role can now read the post
		const result2 = await client.post.findUnique({
			where: {
				id: post.id,
			},
		});

		expect(result2?.id).toBe(post.id);
	});
});
