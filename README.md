# vintasend-prisma-template-manager

PostgreSQL storage for
[VintaSend managed templates](https://github.com/vintasoftware/vintasend-ts-managed-templates),
through Prisma: an implementation of `BaseTemplateManagerBackend` that keeps template versions,
tags and the status audit trail as rows in your application's database.

If you already store notifications with
[vintasend-prisma](https://github.com/vintasoftware/vintasend-ts-prisma/), this is the matching
piece for templates: the templates behind your notifications live in the same database, under the
same migrations and backups.

## Install

```bash
npm install vintasend-prisma-template-manager
```

Peer: `vintasend-managed-templates`. You bring your own Prisma client (Prisma 7, PostgreSQL); the
package does not import `@prisma/client` itself.

## Schema

Copy the two enums and four models from
[`prisma/schema.prisma`](./prisma/schema.prisma) (also shipped in the package, at
`node_modules/vintasend-prisma-template-manager/prisma/schema.prisma`) into your schema, then
create a migration:

```bash
npx prisma migrate dev --name managed-templates
```

Keep the model, field and relation names: the backend reaches the tables as
`prisma.managedTemplate`, `prisma.managedTemplateTag` and `prisma.managedTemplateStatusHistory`,
and a template's tags through `tagLinks` → `tag`. Table and column names (`@@map`, `@map`) are
yours to change. Ids are `Int`.

| Model | What a row is |
| --- | --- |
| `ManagedTemplate` | One version of a template. Unique on `(key, version)`. |
| `ManagedTemplateTag` | A tag. Unique on `slug`. |
| `ManagedTemplateTagLink` | A tag on a version, with its position. Cascades when either side goes. |
| `ManagedTemplateStatusHistory` | One status change, keyed by `(templateKey, version)` so it outlives the version. |

## Quick start

```ts
import { PrismaPg } from '@prisma/adapter-pg';
import {
  ManagedTemplateEmailRenderer,
  ManagedTemplateService,
} from 'vintasend-managed-templates';
import { PrismaTemplateManagerBackend } from 'vintasend-prisma-template-manager';

import { PrismaClient } from './generated/prisma/client.js';

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

const managerBackend = new PrismaTemplateManagerBackend(prisma);
const renderer = new ManagedTemplateEmailRenderer<Config>(managerBackend, innerRenderer);
const service = new ManagedTemplateService<Config>(managerBackend, renderer);

await service.createTemplate({
  key: 'welcome',
  name: 'Welcome email',
  description: 'Sent right after signup',
  templateManagedBackend: 'prisma',
  bodyTemplate: '<p>Hi {{ name }}, welcome!</p>',
  subjectTemplate: 'Welcome aboard',
  preheaderTemplate: null,
  tenant: null,
  tags: ['onboarding'],
});

await service.activate('welcome', null, 'ops@example.com');
```

The constructor takes any client whose schema has the models above — a plain `PrismaClient` or one
returned by `$extends`. It is typed structurally (`TemplateManagerPrismaClient`), so a client
generated from a schema that drifted from these models fails to compile at that line rather than
at runtime.

Everything else — composition, the lifecycle, tags, filtering — is
[`vintasend-managed-templates`](https://github.com/vintasoftware/vintasend-ts-managed-templates)
and is documented there. This package only decides where the rows go.

### Options

```ts
new PrismaTemplateManagerBackend(prisma, {
  // Let deleteTemplate remove a version that was published. Off by default.
  allowDeletingPublishedVersions: false,
  // Attempts for a write that loses a race on a unique constraint. Default 3.
  transactionAttempts: 3,
});
```

## How it stores things

It follows the rules of `InMemoryTemplateManagerBackend`, the reference implementation in
`vintasend-managed-templates`:

* **An edit inserts the next version, in `draft`.** The version it copied from is left as it was,
  so a notification pinned to v1 renders v1 forever.
* **A version number is never handed out twice.** The next number is one above the highest the key
  has ever had — in a live row, a deleted row, or only in the status history.
* **Retagging edits a version in place.** Tags are how a template is found, not what it renders,
  so they do not spawn a version.
* **Only a never-published version may be deleted**, unless `allowDeletingPublishedVersions` says
  otherwise. Status history is never deleted.

And makes three choices of its own:

* **Deleting a version is a soft delete.** The row stays with `deletedAt` set and every read skips
  it. Clear the column to restore it. Deleting a *tag* is a hard delete, because the seam defines
  it as irreversible: the tag and its links to every version go.
* **Filters, ordering and pagination run in memory**, over the live rows, with the same
  `matchesTemplateFilter` and `sortTemplates` every other backend uses. So every filter and every
  order is supported, and they agree with the other backends exactly. A template store holds tens
  to hundreds of rows, so this is cheap; if yours grows past a few thousand, that is the place to
  push work into SQL.
* **Races are settled by the database.** `(key, version)` and the tag slug are unique columns. Two
  edits of one key that pick the same number, or two writers creating the same tag, make one of
  them fail on the constraint; that write is retried from the start of its transaction, re-reads,
  and takes the next number or finds the tag the other created.

Tag search (`getTags(…, search)`) uses Prisma's `mode: 'insensitive'`, which is PostgreSQL-only.

## Development

```bash
npm install
npm test          # generates the test client, then runs against an in-process PGlite database
npm run typecheck # includes the tests, so it checks the generated client against the backend's types
npm run lint
npm run build
```

The tests need no database: each test file starts [PGlite](https://pglite.dev/) and loads the SQL
that `prisma/schema.prisma` renders to, so the tests always run against the schema as it stands.

## License

MIT
