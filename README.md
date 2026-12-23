<div align="center">
  <img width="200" height="200" src="https://raw.githubusercontent.com/cerebruminc/yates/master/images/yates-icon.png">

[![npm version](https://img.shields.io/npm/v/@cerebruminc/yates)](https://www.npmjs.com/package/@cerebruminc/yates)

  <h1>Yates = Prisma + RLS</h1>

  <p>
    A module for implementing role-based access control with Prisma when using Postgres
  </p>
  <br>
</div>

> English: from Middle English _yates_ ‘gates’ plural of _yate_ Old English _geat_ ‘gate’ hence a topographic or occupational name for someone who lived by the gates of a town or castle and who probably acted as the gatekeeper or porter.

<br>

Yates is a module for implementing role-based access control with Prisma. It is designed to be used with the [Prisma Client](https://www.prisma.io/docs/reference/tools-and-interfaces/prisma-client) and [PostgreSQL](https://www.postgresql.org/). It uses PostgreSQL's [Row Level Security](https://www.postgresql.org/docs/9.5/ddl-rowsecurity.html) feature to provide a simple and secure way to implement role-based access control. This feature allows you to define complex access control rules and have them apply to all of your Prisma queries automatically.

## Prerequisites

Yates now targets **Prisma 7+**.

- `prisma` v7+
- `@prisma/client` v7+
- For PostgreSQL clients, use Prisma's Postgres driver adapter (`@prisma/adapter-pg` + `pg`) when constructing your Prisma client.

Yates uses [Prisma Client extensions](https://www.prisma.io/docs/concepts/components/prisma-client/client-extensions) for query interception and RLS application.

If you are upgrading from older Yates/Prisma versions, see the migration guide: **[MIGRATION.md](./MIGRATION.md)**.

## Installation

```bash
npm i @cerebruminc/yates
```

## Usage

Once you've installed Yates, you can use it in your Prisma project by importing it and calling the `setup` function. This function takes a Prisma Client instance and a configuration object as arguments and returns a client that can intercept all queries and apply the appropriate row-level security policies to them.

Yates uses [Prisma Client Extensions](https://www.prisma.io/docs/concepts/components/prisma-client/client-extensions) to generate the RLS rules and add the RLS checking to the Prisma Client queries. This means that you can use the Prisma Client as you normally would, and Yates will automatically apply the appropriate RLS policies to each query. It also means that you will need to apply your [Prisma Client middleware](https://www.prisma.io/docs/orm/prisma-client/client-extensions/middleware) _before_ creating the Yates client, as middleware cannot be applied to an extended client.

Client extensions share the same API as the Prisma Client, you can use the Yates client as a drop-in replacement for the Prisma Client in your application. They also share the same connection pool as the base client, which means that you can freely create new Yates clients with minimal performance impact.

The `setup` function will generate CRUD abilities for each model in your Prisma schema, as well as any additional abilities that you have defined in your configuration. It will then create a new PG role for each ability and apply the appropriate row-level security policies to each role. Finally, it will create a new PG role for each user role you specify and grant them the appropriate abilities.

For production deployments, prefer the explicit migration/runtime APIs instead of running policy reconciliation during normal application startup:

- `migrateYates(...)` applies roles, grants and row-level security policies. Run this from a deploy or migration job after Prisma migrations.
- `createYatesClient(...)` validates that the current manifest has already been applied, then returns the runtime Prisma extension client without mutating database authorization state.
- `validateYatesSetup(...)` performs the same non-mutating manifest validation without creating a client.

The older `setup(...)` API remains backwards compatible and still performs migration before returning a runtime client, but long-running app processes should avoid it so stale pods cannot downgrade database policies.

When upgrading to setup manifest version 2, run `migrateYates(...)` before starting the new runtime, even if the grants are unchanged. It reconciles once to restore shared policies and their metadata that older migrations could delete. Deploy the upgrade before changing grants. A rollback runs the target build's migration code, so use a build with the fix as the rollback target.

A consumer app can add a deployment-only migration script like this:

```ts
// scripts/yates-migrate.ts
import { PrismaClient } from "@prisma/client";
import { migrateYates } from "@cerebruminc/yates";
import { customAbilities, getRoles } from "../src/rbac/abilities";

const prisma = new PrismaClient();

await migrateYates({
  prisma,
  customAbilities,
  getRoles,
  metadata: {
    appName: process.env.npm_package_name,
    appVersion: process.env.npm_package_version,
    appRevision: process.env.GIT_SHA,
  },
});

await prisma.$disconnect();
```

Then run it after Prisma migrations and before rolling runtime pods, for example:

```json
{
  "scripts": {
    "yates:migrate": "tsx scripts/yates-migrate.ts"
  }
}
```

Runtime startup should use `createYatesClient(...)` with the same `customAbilities` and `getRoles`; it will fail fast if the deploy job did not apply the current manifest.

For Yates to be able to set the correct user role for each request, you must pass a function called `getContext` in the runtime client configuration that will return the user role for the current request. This function will be called for each request and the user role returned will be used to set the `role` in the current session. If you want to bypass RLS completely for a specific role, you can return `null` from the `getContext` function for that role.

For accessing the context of a Prisma query, we recommend using a package like [cls-hooked](https://www.npmjs.com/package/cls-hooked) to store the context in the current session.

### Example

```ts
import { setup } from "@cerebruminc/yates";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: process.env.DATABASE_URL!,
  }),
});

const client = await setup({
    prisma,
    // Define any custom abilities that you want to add to the system.
    customAbilities: () => ({
        USER: {
            Post: {
                insertOwnPost: {
                    description: "Insert own post",
                    // You can express the rule as a Prisma `where` clause.
                    expression: (client, row, context) => {
                      return {
                        // This expression uses a context setting returned by the getContext function
                        authorId: context('user.id')
                      }
                    },
                    operation: "INSERT",
                },
            },
            Comment: {
                deleteOnOwnPost: {
                    description: "Delete comment on own post",
                    // You can also express the rule as a conventional Prisma query.
                    expression: (client, row, context) => {
                      return client.post.findFirst({
                        where: {
                          id: row('postId'),
                          authorId: context('user.id')
                        }
                      })
                    },
                    operation: "DELETE",
                },
            },
            User: {
                updateOwnUser: {
                    description: "Update own user",
                    // For low-level control you can also write expressions as a raw SQL string.
                    expression: `current_setting('user.id') = "id"`,
                    operation: "UPDATE",
                },
            }
        }
    }),
    // Return a mapping of user roles and abilities.
    // This function is parameterised with a list of all CRUD abilities that have been
    // automatically generated by Yates, as well as any customAbilities that have been defined.
    getRoles: (abilities) => {
      return {
        SUPER_ADMIN: "*",
        USER: [
            abilities.User.read,
            abilities.Comment.read
        ],
      };
    },
    getContext: () => {
      // Here we are using cls-hooked to access the context in the current session.
      const ctx = clsSession.get("ctx");
      if (!ctx) {
        return null;
      }
      const { user } = ctx;

      const role = user.role

      return {
        role,
        context: {
            // This context setting will be available in ability expressions using `current_setting('user.id')`
          'user.id': user.id,
        },
      };
    },
    options: {
      // The maximum amount of time Yates will wait to acquire a transaction from the database. The default value is 30 seconds.
      txMaxWait: 5000,
      // The maximum amount of time the Yates query transaction can run before being canceled and rolled back. The default value is 30 seconds.
      txTimeout: 10000,
    }
});
```

`txMaxWait` and `txTimeout` apply to transactions that Yates opens for standalone queries. For an explicit interactive transaction, pass `maxWait` and `timeout` to Prisma's `$transaction` call; Yates reuses the caller-owned transaction.

### Reading rows the current role can update

Use `findManyWritable` when a read needs to check both `SELECT` and `UPDATE` policies, for example before signing an upload URL. Pass a Yates client, the model name, a list of IDs and Prisma `findMany` arguments.

```ts
import { findManyWritable } from "@cerebruminc/yates";

const users = await findManyWritable(client, "user", userIds, {
  select: { id: true, email: true, posts: { select: { title: true } } },
});

if (users.length !== new Set(userIds).size) {
  throw new Error("User not found");
}
```

Yates locks the requested rows with `SELECT ... FOR NO KEY UPDATE` and runs Prisma's `findMany` over the permitted IDs in the same transaction. The check leaves rows unchanged. It requires a writable database, a Yates client and a non-null request context.

- Use a model whose `id` is a unique `String` stored as PostgreSQL `text` or `varchar`. Native `uuid` columns are unsupported.
- Each matching ID appears once. Use `orderBy` to sort the results. Prisma filters and pagination apply to the permitted rows.
- Only the requested model is checked for update access. Related records follow their normal read policies. New values in a later update must still pass the database's write checks.
- Inside an interactive transaction, pass its transaction client. Failed locks or reads roll back to a savepoint. Successful reads hold locks until the transaction ends, even if earlier middleware then throws. Updates, deletes and other writable checks on those rows wait. Ordinary reads can continue.

Prisma `query` and `result` extensions apply. The helper bypasses `model` overrides of `findMany`. Put soft-delete filters in `where` or a `query` extension.

- **Before Yates**, query extensions see the original arguments and must run the query. Yates trusts their results. Register extensions here if they call the helper on their own transaction.
- **After Yates**, query extensions see the permitted IDs in `where`. Yates restores that filter if removed. Extensions may filter, sort or edit rows in place. Yates rejects cached rows, copies, repeated objects, changed IDs and recursive helper calls on the same transaction.

## Configuration

### Abilities

When defining an ability you need to provide the following properties:

- `description`: A description of the ability.
- `expression`: A boolean SQL expression that will be used to filter the results of the query. This expression can use any of the columns in the table that the ability is being applied to, as well as any context settings that have been defined in the `getContext` function.
  - For `INSERT`, `UPDATE` and `DELETE` operations, the expression uses the values from the row being inserted. If the expression returns `false` for a row, that row will not be inserted, updated or deleted.
  - For `SELECT` operations, the expression uses the values from the row being returned. If the expression returns `false` for a row, that row will not be returned.
- `operation`: The operation that the ability is being applied to. This can be one of `CREATE`, `READ`, `UPDATE` or `DELETE`.

### Debug

To run Yates in debug mode, use the environment variable `DEBUG=yates`.

## Known limitations

### Nested transactions

On modern Prisma versions (v7+), nested transactions are supported, so Yates queries executed inside an outer transaction now roll back correctly when the outer transaction fails.

If you intentionally need to bypass Yates/RLS for a request, you can still return `null` from `getContext()`.

### Overlapping queries in a transaction

Inside an interactive transaction, concurrent reads that reach Yates together with the same role, settings and savepoint share one scope. Prisma can batch compatible `findUnique` and `findUniqueOrThrow` calls, including fluent relation lookups. Yates waits for every read in the group to settle before resetting the role, even when one fails. Each caller receives its own result or error. When PostgreSQL aborts the transaction, affected reads report the original error. Yates runs reads that Prisma skipped individually under the same scope.

Writes, `findManyWritable`, savepoint operations and scope changes (including switching to or from bypass) separate groups. Yates runs reads handled by a later query extension one at a time so the extension can write or open a savepoint. Register extensions before Yates to retain batching. Prisma query event listeners inside a shared read cannot write or open a nested transaction on that connection. Run raw queries separately because they bypass the queue.

This does not combine standalone calls into a transaction. To compare both paths, run the [read benchmark](benchmarks/README.md).

For all-or-nothing writes, let errors propagate out of the transaction callback. If you catch an application error and continue, other successful writes can commit. If PostgreSQL aborts the transaction, it discards those writes even if Prisma resolves the callback.

Await nested transactions before continuing outer work, or it can roll back with them. Yates rejects model queries after rollback with Prisma's `P2028`. Raw queries skip this check and can run in the parent after a nested rollback. If a deeper transaction is still open on failure, Prisma rolls back the whole transaction.

Prefer registering query extensions before Yates. Of the standalone queries with a context, only `findManyWritable` runs later extensions. Inside a transaction, later extensions must await all their queries before Yates resets the role and its policies stop applying. Keep the same Yates and Node.js async contexts. Losing context or creating a circular wait between concurrent transactions can leave queries pending past the timeout.

### Unsupported Prisma Client query features

If you are using the Prisma Client to construct an ability expression, the following `where` keywords are not supported.

- `AND`
- `OR`
- `NOT`
- `is`
- `isNot`

Additionally, using context or row values to query Prisma Enums is not supported.

If you need to use these expressions, you can use the `expression` property of the ability to write a raw SQL expression instead.

## License

The project is licensed under the MIT license.

  <br>
  <br>

<div align="center">

![Cerebrum](./images/powered-by-cerebrum-lm.png#gh-light-mode-only)
![Cerebrum](./images/powered-by-cerebrum-dm.svg#gh-dark-mode-only)

</div>
