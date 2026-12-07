# Database migrations (Pyway)

Forward-only SQL migrations for the API's MySQL database. Managed by
[Pyway](https://github.com/sergiosbx/pyway).

## Layout

```
infra/schema/
├── README.md                     this file
├── .pyway.conf.example           template — copy to .pyway.conf
├── .pyway.conf                   gitignored — your local config (with password)
├── migrate.sh                    pyway migrate with a resolved config (use this)
└── migrations/
    ├── V0_00__baseline_schema.sql    idempotent snapshot of pre-Pyway tables
    ├── V1_00__…                      first real migration
    └── V{N}_00__…                    ...
```

Migrations are named `V{major}_{minor}__{description}.sql` (e.g.
`V2_00__add_foo.sql`). The version determines order. Once a migration has
been applied to any environment **do not edit the file** — Pyway tracks a
checksum per applied migration and will refuse to run if a file's contents
drift from what's recorded.

## One-time install

Pyway is a Python package. Per the project rule, install with `pipx` (not
`pip` against system Python):

```bash
pipx install pyway
```

## One-time config

Copy the example config and fill in DB connection details from your
password manager. The real file is gitignored.

```bash
cd infra/schema
cp .pyway.conf.example .pyway.conf
$EDITOR .pyway.conf
```

## Running migrations

Pyway auto-loads `.pyway.conf` from the current working directory, so no
env vars or shell sourcing needed.

```bash
cd infra/schema
pyway info       # show which migrations are pending vs applied
./migrate.sh     # apply pending migrations
```

`migrate.sh` resolves the connection once (`PYWAY_DATABASE_*` env vars over
`.pyway.conf`) and runs `pyway migrate` with that config, so an admin override
for a migration that needs DROP / CREATE VIEW works reliably; it is also where
a code-side data step would go if a migration ever needs one. Use it instead
of a bare `pyway migrate`.

The first `pyway` run against the live DB will:
- Create a `pyway` tracking table in the target schema.
- Run `V000__baseline_schema.sql` — every statement is `CREATE TABLE IF NOT
  EXISTS`, so this is a **no-op against the existing DB** and only does
  real work on a fresh install (local, restore-from-scratch).
- Run `V001` and any later migrations against the live tables.

Confirm with `pyway info` afterwards — the `pyway` table should list every
file in `migrations/` as applied.

## Adding a new migration

1. Pick the next sequential number: `ls migrations/ | tail -1` and add one
   to the major version.
2. Create `V{N}_00__short_description.sql` with the DDL/DML.
3. Make the SQL idempotent if possible (`CREATE TABLE IF NOT EXISTS`,
   `ALTER TABLE … ADD COLUMN IF NOT EXISTS …` where MySQL supports it).
4. Test against a local copy of the DB before running against prod.
5. Commit and open a PR. The migration is applied to prod by a maintainer
   running `pyway migrate` from local dev.

## Notes

- DDL in MySQL auto-commits per statement; transactions inside a migration
  file don't give you rollback. Either keep migrations small and reversible
  by hand, or split risky changes across multiple files so a failure leaves
  a clear partial state.
- The `pyway` tracking table lives in the same database as the data tables.
  Don't manually edit it — use `pyway` commands.
- There's no auto-deploy yet. If we later want CI-driven migrations,
  GitHub Actions with a manual `workflow_dispatch` is the next step.
- `PYWAY_DATABASE_*` env vars override `.pyway.conf` **when going through
  `migrate.sh`** (e.g. `PYWAY_DATABASE_USERNAME=admin … ./migrate.sh` for a
  migration that needs DROP). Bare `pyway` in this version (0.3.30) lets the
  conf file win over env vars and flags, so pass `-c <file>` to it instead.
