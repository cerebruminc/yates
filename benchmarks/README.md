# Interactive read benchmark

Use an isolated PostgreSQL instance with the primary test migrations applied. The benchmark runs Yates setup (including role and policy changes) and inserts synthetic rows. Do not point it at an application database. Use `npm ci`, then `npm run setup:ci` with both test database URLs set. From the checkout root:

```sh
npm run build
bench=$(mktemp -d)
npm install --prefix "$bench" --no-audit --no-fund graphql@16.14.0
NODE_PATH="$bench/node_modules" BENCHMARK_DATABASE_URL="$DATABASE_URL" node benchmarks/read-groups.cjs
```

To compare revisions, copy the same `.cjs` file into `benchmarks/` in each checkout and run against the same PostgreSQL configuration with the same Prisma version. Run sequentially. Each scenario discards three warmups and reports nearest-rank p50 and p95 in milliseconds over 20 runs. Counts are data SELECTs / all Prisma query events (including role management), not wire round trips. Setup, seeding, GraphQL parsing and assertions are outside the timer.

`lookup` and `bypass` each issue 100 concurrent unique lookups in one interactive transaction. `graphql` executes a GraphQL.js list query with 100 parents and one fluent relation resolver per parent inside an interactive transaction. `standalone` executes the same query without a surrounding transaction. Every run checks the ordered parent IDs and, for GraphQL, the exact related rows. These are local database and resolver measurements, not HTTP endpoint timings.
