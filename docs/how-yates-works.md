# How Yates works

You can open two files on your team’s page. **A** is an attachment you can edit. **B** is a signed PDF you can view but cannot replace. What should happen if you ask for upload links for both?

An upload link lets your browser write directly to storage. The database never sees the upload, so the app must check your permissions **before** it signs any links.

## Who decides which files you can change?

Yates connects your app’s Prisma queries to PostgreSQL’s permission rules. At deployment, `migrateYates` installs the rules. At startup, `createYatesClient` checks that they match the app’s configuration.

For each request, the app supplies a role and settings such as your user ID through `getContext`. Yates applies them to the connection. PostgreSQL checks each row against the rules for that role. This is **row-level security**.

## Why the permission check takes its own turn

A normal read returns both files. To check which you can replace, the app calls [`findManyWritable`](../README.md#reading-rows-the-current-role-can-update), introduced in [#153](https://github.com/cerebruminc/yates/pull/153).

![One connection runs the permission check between two queries. A passes both checks. B fails the update check. The app receives only A and issues no upload links.](./upload-permissions.png)

1. Yates asks PostgreSQL to lock the requested rows in ID order with `SELECT … FOR NO KEY UPDATE`. PostgreSQL applies both the read and update policies. Only A qualifies.
2. Prisma runs `findMany` over the permitted IDs. The app’s filters and pagination still apply. The check changes no rows.
3. The app requires every requested ID. B is missing, so **the app rejects the whole batch**.

The lock lasts until the transaction ends. With a regular client, the helper ends its transaction before returning. To keep the lock through later database work, pass the client from an open transaction.

### Why the queue matters

An interactive transaction groups operations on one connection. That connection has one current role. Prisma may need several SQL statements to load related rows. If queries overlap, one could clear the role while another still needs it.

[#154](https://github.com/cerebruminc/yates/pull/154) queues model queries on each interactive transaction. Yates applies the role and settings for each turn, then clears them when the work finishes.

Yates sets a **savepoint** before locking rows. If the lock or read fails, Yates rolls back to that point, preserving earlier updates. A denied row simply drops out of the result.

## When two reads can share a turn

Now open both files. The app starts two lookups by ID in one transaction. If each takes its own turn, Prisma cannot combine them.

![Two compatible reads can share one turn and return A and B to their respective callers. If a permission check comes between the reads, each of the three operations takes a separate turn.](./read-batching.png)

[#155](https://github.com/cerebruminc/yates/pull/155) lets adjacent reads that arrive together share a turn when the role, settings and savepoint match. **Yates decides which reads can run together. Prisma decides which reads can use one SQL query.**

Yates waits for every read before clearing the role. Each caller gets its own result or error. If Prisma skips a read after another fails, Yates runs the skipped read individually under the same role. If PostgreSQL aborts the transaction, affected callers get the original database error.

Writes, permission checks and savepoint changes separate groups. If a query extension registered after Yates handles a read, that read runs alone because the extension may write. Raw SQL bypasses the queue. See [transaction limits](../README.md#overlapping-queries-in-a-transaction).

## Follow the example in the code

- [Permission check](../src/find-many-writable.ts) and [tests for visible and writable rows](../test/integration/find-many-writable.spec.ts). The tests use `User` rows.
- [Transaction queue and role changes](../src/index.ts), [nested rollback tests](../test/integration/nested-transactions.spec.ts) and [read grouping tests](../test/integration/read-groups.spec.ts).
- [Reproduce the query counts](../benchmarks/README.md) for 100 lookups in a transaction.
