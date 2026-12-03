# Backend layout

- `app.ts` composes route registrations in their original order; `server.ts` owns startup and shutdown.
- `config/` contains environment loading, migrations, and admin seeding.
- `plugins/app-context.ts` creates Fastify, installs shared hooks and multipart handling, and provides typed dependencies to routes.
- `modules/` groups routes and existing services/schema helpers by domain (auth, users, tenants, forms, submissions, media, contact, integrations, delivery, management, health).
- `common/` contains shared types, security/utilities, errors, and the PostgreSQL repository.
- `jobs/` contains the email/delivery worker and worker loop.
- `../tests/unit/` and `../tests/integration/` separate helper tests from application/runtime/database tests.

The application continues to use PostgreSQL and session-token authentication. Route handlers retain their existing orchestration logic; there are no placeholder controller/repository wrappers. The shared Store contract and PostgreSQL repository remain together because they implement transactions spanning multiple domains.

Run `npm run typecheck`, `npm test`, and `npm run build` from the backend directory. Database integration tests retain their existing opt-in setup. Worker, migration, seed, and Docker scripts point to the new locations.
