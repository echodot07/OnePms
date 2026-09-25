# OnePMS

Hotel property-management system for Welcome Suites Hazelwood.

Start with [`CLAUDE_HANDOFF.md`](CLAUDE_HANDOFF.md) for completed work, integration status, remaining engineering work, safety requirements, and the recommended build order.

## Layout

| Path | What it is |
| --- | --- |
| `dist/index.html` | Current prototype (static, browser localStorage). Still the live demo site. |
| `packages/db` | Production database schema (Drizzle + PostgreSQL) and migrations |
| `packages/db/sql/constraints.sql` | Database-enforced safety rules (also applied as migration `0001`) |
| `docs/database-design.md` | Plain-English database design for review |
| `apps/web`, `apps/api`, `packages/domain`, `packages/integrations` | Planned — not created yet |

## Commands

```sh
npm install
npm run typecheck
npm run db:generate   # after changing the schema
npm run db:migrate    # needs DATABASE_URL (see .env.example)
```

SHR CRS, OTA synchronization, Shift4 payments, and night-audit financial postings remain simulations until production services and certifications are completed. Keep Jonas Chorum running until verified parallel operation and cutover approval.
