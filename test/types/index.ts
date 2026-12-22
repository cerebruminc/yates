import { PrismaClient } from "@prisma/client";
import _ from "lodash";
import { findManyWritable, setup } from "../../src";
import { createPrismaClient } from "../helpers/prisma-client";

const run = async () => {
	// it should error if an invalid model is used
	setup({
		prisma: createPrismaClient(),
		customAbilities: {
			// @ts-expect-error
			ThisModelDoesntExist: {
				readOwnUser: {
					description: "Read own user",
					operation: "SELECT",
					expression: "true",
				},
			},
		},
		// @ts-expect-error
		getRoles(abilities) {
			return {
				User: [abilities.User.readOwnUser],
			};
		},
		getContext: () => ({
			role: "User",
			context: {},
		}),
	});

	// It should error if an unknown custom ability is used
	setup({
		prisma: createPrismaClient(),
		customAbilities: {},
		getRoles(abilities) {
			return {
				// @ts-expect-error
				User: [abilities.User.superCustomAbility],
			};
		},
		getContext: () => ({
			role: "User",
			context: {},
		}),
	});

	// It should error if an incorrect where clause is used for a custom ability
	setup({
		prisma: createPrismaClient(),
		customAbilities: {
			User: {
				superCustomAbility: {
					description: "Super custom ability",
					operation: "SELECT",
					// @ts-expect-error
					expression: (_client, _row, _context) => {
						return {
							foo: "bar",
						};
					},
				},
			},
		},
		// @ts-expect-error
		getRoles(abilities) {
			return {
				User: [abilities.User.superCustomAbility],
			};
		},
		getContext: () => ({
			role: "User",
			context: {},
		}),
	});

	// It should error if an incorrect row key is used for a custom ability
	setup({
		prisma: createPrismaClient(),
		customAbilities: {
			User: {
				superCustomAbility: {
					description: "Super custom ability",
					operation: "SELECT",
					// @ts-expect-error
					expression: (_client, row, _context) => {
						return {
							// @ts-expect-error
							id: row("foo"),
						};
					},
				},
			},
		},
		// @ts-expect-error
		getRoles(abilities) {
			return {
				User: [abilities.User.superCustomAbility],
			};
		},
		getContext: () => ({
			role: "User",
			context: {},
		}),
	});

	// It should error if an incorrect context key is used for a custom ability
	setup({
		prisma: createPrismaClient(),
		customAbilities: {
			User: {
				superCustomAbility: {
					description: "Super custom ability",
					operation: "SELECT",
					expression: (_client, _row, context) => {
						return {
							// @ts-expect-error
							id: context("foo"),
						};
					},
				},
			},
		},
		getRoles(abilities) {
			return {
				User: [abilities.User.superCustomAbility],
			};
		},
		getContext: () => ({
			role: "User",
			context: {
				"user.id": "123",
			},
		}),
	});

	const client: PrismaClient = createPrismaClient();

	// It should infer the result from select, including relations
	const users = await findManyWritable(client, "user", ["id"], {
		where: { email: { contains: "@" } },
		select: { id: true, posts: { select: { title: true } } },
	});
	const title: string = users[0].posts[0].title;
	// @ts-expect-error
	users[0].email;

	// It should return every scalar when there is no select
	const email: string = (await findManyWritable(client, "user", ["id"], {}))[0]
		.email;

	// It should accept a transaction client
	await client.$transaction((tx) => findManyWritable(tx, "user", ["id"], {}));

	// It should error if the model is unknown
	// @ts-expect-error
	await findManyWritable(client, "unknown", ["id"], {});

	// It should error if the model has no string ID
	// @ts-expect-error
	await findManyWritable(client, "post", ["1"], {});

	const model = Math.random() < 0.5 ? "user" : "post";
	// @ts-expect-error Every possible model must have a unique string ID
	await findManyWritable(client, model, ["id"], {});

	// It should error if the arguments are not valid for the model
	await findManyWritable(client, "user", ["id"], {
		// @ts-expect-error
		where: { foo: "bar" },
	});

	return { title, email };
};
