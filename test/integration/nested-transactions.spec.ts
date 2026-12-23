import { Prisma, PrismaClient } from "@prisma/client";
import { v4 as uuid } from "uuid";
import { setup } from "../../src";
import { createPrismaClient } from "../helpers/prisma-client";

// This function is setup to demonstrate the behaviour of nested transactions and rollbacks in Prisma.
// This example is based on interactive transaction docs on the Prisma website:
// https://www.prisma.io/docs/concepts/components/prisma-client/transactions#interactive-transactions
async function transfer(
	client: PrismaClient,
	from: string,
	to: string,
	amount: number,
) {
	return await client.$transaction(async (tx) => {
		// 1. Decrement amount from the sender.
		const sender = await tx.account.update({
			data: {
				balance: {
					decrement: amount,
				},
			},
			where: {
				email: from,
			},
		});

		// 2. Verify that the sender's balance didn't go below zero.
		if (sender.balance < 0) {
			throw new Error(`${from} doesn't have enough to send ${amount}`);
		}

		// 3. Increment the recipient's balance by amount
		const recipient = await tx.account.update({
			data: {
				balance: {
					increment: amount,
				},
			},
			where: {
				email: to,
			},
		});

		return recipient;
	});
}

describe("nested transactions", () => {
	it("should apply restrictive context without leaking it between nested queries", async () => {
		const admin = createPrismaClient();
		const role = `USER_${uuid()}`;
		const allowedTitle = `allowed-${uuid()}`;
		const deniedTitle = `denied-${uuid()}`;
		await admin.post.createMany({
			data: [{ title: allowedTitle }, { title: deniedTitle }],
		});

		let currentContext: {
			role: string;
			context: Record<string, string>;
		} | null = {
			role,
			context: { "post.title": allowedTitle },
		};
		const client = await setup({
			prisma: createPrismaClient(),
			customAbilities: {
				Post: {
					readMatchingTitle: {
						description: "Read posts matching the current context title",
						operation: "SELECT",
						expression: "current_setting('post.title', true) = title",
					},
				},
			},
			getRoles(abilities) {
				return {
					[role]: [abilities.Post.readMatchingTitle],
				};
			},
			getContext: () => currentContext,
		});

		await client.$transaction(async (outerTx) => {
			await outerTx.$transaction(async (innerTx) => {
				const allowed = await innerTx.post.findMany({
					where: { title: { in: [allowedTitle, deniedTitle] } },
				});
				expect(allowed.map(({ title }) => title)).toEqual([allowedTitle]);

				currentContext = { role, context: {} };
				const withoutTitleContext = await innerTx.post.findMany({
					where: { title: { in: [allowedTitle, deniedTitle] } },
				});
				expect(withoutTitleContext).toEqual([]);

				currentContext = null;
				const bypassed = await innerTx.post.findMany({
					where: { title: { in: [allowedTitle, deniedTitle] } },
					orderBy: { title: "asc" },
				});
				expect(bypassed.map(({ title }) => title)).toEqual(
					[allowedTitle, deniedTitle].sort(),
				);
			});
		});
	});

	it("should forward transaction limits to Yates query transactions", async () => {
		const prisma = createPrismaClient();
		const transactionSpy = jest.spyOn(prisma, "$transaction");
		const role = `USER_${uuid()}`;
		const client = await setup({
			prisma,
			getRoles(_abilities) {
				return { [role]: "*" };
			},
			getContext: () => ({ role, context: {} }),
			options: { txMaxWait: 1234, txTimeout: 5678 },
		});
		transactionSpy.mockClear();

		await client.account.findMany();

		expect(transactionSpy).toHaveBeenCalledWith(expect.anything(), {
			maxWait: 1234,
			timeout: 5678,
		});
	});

	it("should preserve P2002 from a failed operation during transaction cleanup", async () => {
		const role = `USER_${uuid()}`;
		const client = await setup({
			prisma: createPrismaClient(),
			getRoles(_abilities) {
				return { [role]: "*" };
			},
			getContext: () => ({ role, context: {} }),
		});
		const organizationName = `organization-${uuid()}`;

		await client.organization.create({
			data: { name: organizationName },
		});

		await expect(
			client.$transaction((tx) =>
				tx.organization.create({
					data: { name: organizationName },
				}),
			),
		).rejects.toMatchObject({ code: "P2002" });
	});

	it("should rollback transactions if the outer transaction fails with Yates enabled", async () => {
		const role = `USER_${uuid()}`;
		const client = await setup({
			prisma: createPrismaClient(),
			getRoles(_abilities) {
				return {
					[role]: "*",
				};
			},
			getContext: () => ({
				role,
				context: {},
			}),
		});

		const email1 = `alice-${uuid()}@example.com`;
		const account1 = await client.account.create({
			data: {
				email: email1,
				balance: 100,
			},
		});
		const email2 = `bob-${uuid()}@example.com`;
		const account2 = await client.account.create({
			data: {
				email: email2,
				balance: 100,
			},
		});

		// This transfer is successful
		await transfer(client as PrismaClient, email1, email2, 100);
		// This transfer fails because Alice doesn't have enough funds in her account
		await expect(
			transfer(client as PrismaClient, email1, email2, 100),
		).rejects.toThrow();

		// With nested transaction support, the failed transfer is rolled back.
		const result1 = await client.account.findUniqueOrThrow({
			where: {
				id: account1.id,
			},
		});

		expect(result1.balance).toBe(0);

		const result2 = await client.account.findUniqueOrThrow({
			where: {
				id: account2.id,
			},
		});

		expect(result2.balance).toBe(200);
	});

	it("should support nested interactive transactions with Yates", async () => {
		const role = `USER_${uuid()}`;
		const client = await setup({
			prisma: createPrismaClient(),
			getRoles(_abilities) {
				return {
					[role]: "*",
				};
			},
			getContext: () => ({
				role,
				context: {},
			}),
		});

		const email1 = `alice-${uuid()}@example.com`;
		const email2 = `bob-${uuid()}@example.com`;

		const account1 = await client.account.create({
			data: {
				email: email1,
				balance: 100,
			},
		});
		const account2 = await client.account.create({
			data: {
				email: email2,
				balance: 100,
			},
		});

		await client.$transaction(async (outerTx) => {
			await outerTx.$transaction(async (innerTx) => {
				await innerTx.account.update({
					where: { id: account1.id },
					data: { balance: { decrement: 50 } },
				});
				await innerTx.account.update({
					where: { id: account2.id },
					data: { balance: { increment: 50 } },
				});
			});
		});

		const afterCommit1 = await client.account.findUniqueOrThrow({
			where: { id: account1.id },
		});
		const afterCommit2 = await client.account.findUniqueOrThrow({
			where: { id: account2.id },
		});
		expect(afterCommit1.balance).toBe(50);
		expect(afterCommit2.balance).toBe(150);

		await expect(
			client.$transaction(async (outerTx) => {
				await outerTx.$transaction(async (innerTx) => {
					await innerTx.account.update({
						where: { id: account1.id },
						data: { balance: { decrement: 25 } },
					});
					await innerTx.account.update({
						where: { id: account2.id },
						data: { balance: { increment: 25 } },
					});
				});

				throw new Error("force outer rollback");
			}),
		).rejects.toThrow("force outer rollback");

		const afterRollback1 = await client.account.findUniqueOrThrow({
			where: { id: account1.id },
		});
		const afterRollback2 = await client.account.findUniqueOrThrow({
			where: { id: account2.id },
		});
		expect(afterRollback1.balance).toBe(50);
		expect(afterRollback2.balance).toBe(150);
	});

	it("should allow a nested rollback to be caught while outer transaction continues with Yates", async () => {
		const role = `USER_${uuid()}`;
		const client = await setup({
			prisma: createPrismaClient(),
			getRoles(_abilities) {
				return {
					[role]: "*",
				};
			},
			getContext: () => ({
				role,
				context: {},
			}),
		});

		const a1 = await client.account.create({
			data: {
				email: `a1-${uuid()}@example.com`,
				balance: 100,
			},
		});
		const a2 = await client.account.create({
			data: {
				email: `a2-${uuid()}@example.com`,
				balance: 100,
			},
		});
		const a3 = await client.account.create({
			data: {
				email: `a3-${uuid()}@example.com`,
				balance: 100,
			},
		});

		await client.$transaction(async (outerTx) => {
			await outerTx.account.update({
				where: { id: a1.id },
				data: { balance: { decrement: 10 } },
			});

			try {
				await outerTx.$transaction(async (innerTx) => {
					await innerTx.account.update({
						where: { id: a2.id },
						data: { balance: { increment: 10 } },
					});
					throw new Error("inner rollback");
				});
			} catch (e) {
				expect((e as Error).message).toBe("inner rollback");
			}

			await outerTx.account.update({
				where: { id: a3.id },
				data: { balance: { increment: 10 } },
			});
		});

		const r1 = await client.account.findUniqueOrThrow({ where: { id: a1.id } });
		const r2 = await client.account.findUniqueOrThrow({ where: { id: a2.id } });
		const r3 = await client.account.findUniqueOrThrow({ where: { id: a3.id } });

		expect(r1.balance).toBe(90);
		expect(r2.balance).toBe(100);
		expect(r3.balance).toBe(110);
	});

	it("should support deep nesting (3 levels) with Yates", async () => {
		const role = `USER_${uuid()}`;
		const client = await setup({
			prisma: createPrismaClient(),
			getRoles(_abilities) {
				return {
					[role]: "*",
				};
			},
			getContext: () => ({
				role,
				context: {},
			}),
		});

		const a1 = await client.account.create({
			data: {
				email: `d1-${uuid()}@example.com`,
				balance: 100,
			},
		});
		const a2 = await client.account.create({
			data: {
				email: `d2-${uuid()}@example.com`,
				balance: 100,
			},
		});
		const a3 = await client.account.create({
			data: {
				email: `d3-${uuid()}@example.com`,
				balance: 100,
			},
		});

		await client.$transaction(async (tx) => {
			await tx.account.update({
				where: { id: a1.id },
				data: { balance: { decrement: 10 } },
			});

			await tx.$transaction(async (tx2) => {
				await tx2.account.update({
					where: { id: a2.id },
					data: { balance: { increment: 10 } },
				});

				await tx2.$transaction(async (tx3) => {
					await tx3.account.update({
						where: { id: a2.id },
						data: { balance: { decrement: 5 } },
					});
					await tx3.account.update({
						where: { id: a3.id },
						data: { balance: { increment: 5 } },
					});
				});
			});
		});

		const r1 = await client.account.findUniqueOrThrow({ where: { id: a1.id } });
		const r2 = await client.account.findUniqueOrThrow({ where: { id: a2.id } });
		const r3 = await client.account.findUniqueOrThrow({ where: { id: a3.id } });

		expect(r1.balance).toBe(90);
		expect(r2.balance).toBe(105);
		expect(r3.balance).toBe(105);
	});

	it("should support sequential nested transactions with Yates", async () => {
		const role = `USER_${uuid()}`;
		const client = await setup({
			prisma: createPrismaClient(),
			getRoles(_abilities) {
				return {
					[role]: "*",
				};
			},
			getContext: () => ({
				role,
				context: {},
			}),
		});

		const a1 = await client.account.create({
			data: {
				email: `s1-${uuid()}@example.com`,
				balance: 100,
			},
		});
		const a2 = await client.account.create({
			data: {
				email: `s2-${uuid()}@example.com`,
				balance: 100,
			},
		});
		const a3 = await client.account.create({
			data: {
				email: `s3-${uuid()}@example.com`,
				balance: 100,
			},
		});

		await client.$transaction(async (tx) => {
			await tx.$transaction(async (tx2) => {
				await tx2.account.update({
					where: { id: a1.id },
					data: { balance: { decrement: 5 } },
				});
				await tx2.account.update({
					where: { id: a2.id },
					data: { balance: { increment: 5 } },
				});
			});

			await tx.$transaction(async (tx3) => {
				await tx3.account.update({
					where: { id: a2.id },
					data: { balance: { decrement: 5 } },
				});
				await tx3.account.update({
					where: { id: a3.id },
					data: { balance: { increment: 5 } },
				});
			});
		});

		const r1 = await client.account.findUniqueOrThrow({ where: { id: a1.id } });
		const r2 = await client.account.findUniqueOrThrow({ where: { id: a2.id } });
		const r3 = await client.account.findUniqueOrThrow({ where: { id: a3.id } });

		expect(r1.balance).toBe(95);
		expect(r2.balance).toBe(100);
		expect(r3.balance).toBe(105);
	});

	it("should keep outer transaction open after nested commit with Yates", async () => {
		const role = `USER_${uuid()}`;
		const client = await setup({
			prisma: createPrismaClient(),
			getRoles(_abilities) {
				return {
					[role]: "*",
				};
			},
			getContext: () => ({
				role,
				context: {},
			}),
		});

		const a1 = await client.account.create({
			data: {
				email: `o1-${uuid()}@example.com`,
				balance: 100,
			},
		});
		const a2 = await client.account.create({
			data: {
				email: `o2-${uuid()}@example.com`,
				balance: 100,
			},
		});
		const a3 = await client.account.create({
			data: {
				email: `o3-${uuid()}@example.com`,
				balance: 100,
			},
		});

		await client.$transaction(async (tx) => {
			await tx.account.update({
				where: { id: a1.id },
				data: { balance: { decrement: 10 } },
			});

			await tx.$transaction(async (tx2) => {
				await tx2.account.update({
					where: { id: a2.id },
					data: { balance: { increment: 10 } },
				});
			});

			// If nested commit closes outer tx incorrectly, this query/update should fail.
			await tx.account.update({
				where: { id: a3.id },
				data: { balance: { increment: 10 } },
			});
		});

		const r1 = await client.account.findUniqueOrThrow({ where: { id: a1.id } });
		const r2 = await client.account.findUniqueOrThrow({ where: { id: a2.id } });
		const r3 = await client.account.findUniqueOrThrow({ where: { id: a3.id } });

		expect(r1.balance).toBe(90);
		expect(r2.balance).toBe(110);
		expect(r3.balance).toBe(110);
	});

	it("should allow nested transactions in concurrent top-level transactions with Yates", async () => {
		const role = `USER_${uuid()}`;
		const client = await setup({
			prisma: createPrismaClient(),
			getRoles(_abilities) {
				return {
					[role]: "*",
				};
			},
			getContext: () => ({
				role,
				context: {},
			}),
		});

		const a1 = await client.account.create({
			data: {
				email: `c-a1-${uuid()}@example.com`,
				balance: 100,
			},
		});
		const a2 = await client.account.create({
			data: {
				email: `c-a2-${uuid()}@example.com`,
				balance: 100,
			},
		});
		const b1 = await client.account.create({
			data: {
				email: `c-b1-${uuid()}@example.com`,
				balance: 100,
			},
		});
		const b2 = await client.account.create({
			data: {
				email: `c-b2-${uuid()}@example.com`,
				balance: 100,
			},
		});

		await Promise.all([
			client.$transaction(async (tx) => {
				await tx.account.update({
					where: { id: a1.id },
					data: { balance: { decrement: 10 } },
				});

				await tx.$transaction(async (tx2) => {
					await tx2.account.update({
						where: { id: a2.id },
						data: { balance: { increment: 10 } },
					});
				});
			}),
			client.$transaction(async (tx) => {
				await tx.account.update({
					where: { id: b1.id },
					data: { balance: { decrement: 10 } },
				});

				await tx.$transaction(async (tx2) => {
					await tx2.account.update({
						where: { id: b2.id },
						data: { balance: { increment: 10 } },
					});
				});
			}),
		]);

		const ra1 = await client.account.findUniqueOrThrow({
			where: { id: a1.id },
		});
		const ra2 = await client.account.findUniqueOrThrow({
			where: { id: a2.id },
		});
		const rb1 = await client.account.findUniqueOrThrow({
			where: { id: b1.id },
		});
		const rb2 = await client.account.findUniqueOrThrow({
			where: { id: b2.id },
		});

		expect(ra1.balance).toBe(90);
		expect(ra2.balance).toBe(110);
		expect(rb1.balance).toBe(90);
		expect(rb2.balance).toBe(110);
	});

	it("should rollback transactions if the outer transaction fails if you bypass yates", async () => {
		const role = `USER_${uuid()}`;
		const client = await setup({
			prisma: createPrismaClient(),
			getRoles(_abilities) {
				return {
					[role]: "*",
				};
			},
			// Returning null here bypasses yates
			getContext: () => null,
		});

		const email1 = `alice-${uuid()}@example.com`;
		const account1 = await client.account.create({
			data: {
				email: email1,
				balance: 100,
			},
		});
		const email2 = `bob-${uuid()}@example.com`;
		const account2 = await client.account.create({
			data: {
				email: email2,
				balance: 100,
			},
		});

		// This transfer is successful
		await transfer(client as PrismaClient, email1, email2, 100);
		// This transfer fails because Alice doesn't have enough funds in her account
		await expect(
			transfer(client as PrismaClient, email1, email2, 100),
		).rejects.toThrow();

		// Because we bypassed the Yates internal transaction, the rollback is successful
		// and the "from" account is never debited.
		const result1 = await client.account.findUniqueOrThrow({
			where: {
				id: account1.id,
			},
		});

		expect(result1.balance).toBe(0);

		const result2 = await client.account.findUniqueOrThrow({
			where: {
				id: account2.id,
			},
		});

		expect(result2.balance).toBe(200);
	});

	describe("with overlapping queries", () => {
		const admin = createPrismaClient();
		const createAccountClient = async (scoped = true) => {
			const role = `USER_${uuid()}`;
			const client = await setup({
				prisma: createPrismaClient(),
				getRoles: ({ Account }) => ({
					[role]: [Account.create, Account.read, Account.update],
				}),
				getContext: () =>
					scoped ? { role, context: { "test.setting": "1" } } : null,
			});
			return client as PrismaClient;
		};
		const createAccount = (tx: Prisma.TransactionClient, email: string) =>
			tx.account.create({ data: { email } });
		const getCurrentUser = (tx: Prisma.TransactionClient) =>
			tx.$queryRaw`SELECT current_user::text`;
		const findEmails = async (emails: string[]) => {
			const where = { email: { in: emails } };
			const accounts = await admin.account.findMany({ where });
			return accounts.map(({ email }) => email);
		};

		const contexts = [
			["a role", true],
			["no context", false],
		] as const;

		it.each(contexts)(
			"should keep the writes of a failed nested transaction out of its parent with %s",
			async (_name, scoped) => {
				const client = await createAccountClient(scoped);
				const [queued, sibling, late, after] = [1, 2, 3, 4].map(() => uuid());

				await client.$transaction(async (outer) => {
					const roleBefore = await getCurrentUser(outer);
					let lateWrite: Promise<unknown> | undefined;
					await expect(
						outer.$transaction((inner) => {
							const failure = inner.account
								.update({ where: { email: uuid() }, data: { balance: 1 } })
								.then();
							lateWrite = createAccount(inner, queued).then(() =>
								createAccount(inner, late),
							);
							return Promise.all([
								failure,
								lateWrite,
								createAccount(inner, sibling),
							]);
						}),
					).rejects.toMatchObject({ code: "P2025" });
					// The late write must not set its role before Yates rejects it
					expect(await getCurrentUser(outer)).toEqual(roleBefore);
					await expect(lateWrite).rejects.toMatchObject({
						code: "P2028",
						message: expect.stringContaining("was rolled back"),
					});

					await createAccount(outer, after);
				});

				expect(await findEmails([queued, sibling, late, after])).toEqual([
					after,
				]);
			},
		);

		it.each(contexts)(
			"should report a query after a top-level rollback the way Prisma does with %s",
			async (_name, scoped) => {
				for (const client of [
					await createAccountClient(scoped),
					createPrismaClient(),
				]) {
					let late: Prisma.TransactionClient | undefined;
					await expect(
						client.$transaction(async (tx) => {
							late = tx;
							throw new Error("failed");
						}),
					).rejects.toThrow("failed");
					const error = await late?.account.count().catch((e) => e);
					expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
					expect(error).toMatchObject({
						code: "P2028",
						clientVersion: Prisma.prismaVersion.client,
						message: expect.stringMatching(
							/Transaction already closed: .* cannot be executed on a transaction that was rolled back/,
						),
					});
				}
			},
		);

		it.each(contexts)(
			"should not let a nested commit race a top-level rollback with %s",
			async (_name, scoped) => {
				const client = await createAccountClient(scoped);
				const email = uuid();
				await expect(
					client.$transaction(async (outer) => {
						await createAccount(outer, email);
						await Promise.all([
							outer.$transaction(async () => {}),
							Promise.reject(new Error("outer failed")),
						]);
					}),
				).rejects.toThrow("outer failed");
				expect(await findEmails([email])).toEqual([]);
			},
		);

		it.each(contexts)(
			"should commit nothing if a deeper transaction is open when its parent fails with %s",
			async (_name, scoped) => {
				const client = await createAccountClient(scoped);

				// Prisma rolls back each level in turn, so commit at different points
				for (const writes of [0, 1, 2, 3]) {
					const emails = Array.from({ length: writes + 1 }, () => uuid());
					await expect(
						client.$transaction(async (outer) => {
							await createAccount(outer, emails[0]);
							await outer.$transaction((middle) =>
								Promise.all([
									middle.account.update({
										where: { email: uuid() },
										data: { balance: 1 },
									}),
									middle.$transaction(async (inner) => {
										for (const email of emails.slice(1)) {
											await createAccount(inner, email);
										}
									}),
								]),
							);
						}),
					).rejects.toMatchObject({ code: "P2025" });
					expect(await findEmails(emails)).toEqual([]);
				}
			},
		);

		it("should let a later extension return to its transaction through another one", async () => {
			const client = await createAccountClient();
			const steps: (() => Promise<number>)[] = [];
			const extended = client.$extends({
				query: {
					account: {
						async count({ args, query }) {
							await steps.shift()?.();
							return query(args);
						},
					},
				},
			});

			await extended.$transaction(async (first) => {
				steps.push(
					() => extended.$transaction((second) => second.account.count()),
					// The first query is still waiting for the extension
					() => first.$transaction((nested) => nested.account.count()),
					() => first.account.count(),
				);
				await first.account.count();
			});
			expect(steps).toEqual([]);
		});

		it("should not open a nested transaction in the middle of another query", async () => {
			const client = await createAccountClient();
			const [outside, inside] = [uuid(), uuid()];

			await client.$transaction(async (outer) => {
				const roleBefore = await getCurrentUser(outer);
				const write = createAccount(outer, outside).then();
				// The write has set its role once this returns
				await getCurrentUser(outer);
				await expect(
					outer.$transaction(async (inner) => {
						await createAccount(inner, inside);
						throw new Error("rejected by the caller");
					}),
				).rejects.toThrow("rejected by the caller");
				await write;

				// A savepoint from inside the write would restore its role
				expect(await getCurrentUser(outer)).toEqual(roleBefore);
			});

			expect(await findEmails([outside, inside])).toEqual([outside]);
		});

		it("should still reject a nested transaction that isn't awaited", async () => {
			const client = await createAccountClient();
			const email = uuid();

			await expect(
				client.$transaction(async (outer) => {
					await createAccount(outer, email);
					outer.$transaction(() => new Promise(() => {}));
				}),
			).rejects.toThrow("while a nested transaction is still active");

			expect(await findEmails([email])).toEqual([]);
		});
	});
});
