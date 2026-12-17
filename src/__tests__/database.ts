/**
 * A real PostgreSQL for the tests, in process: PGlite, loaded with the SQL `prisma/schema.prisma`
 * renders to, behind the client Prisma generates from the same schema.
 *
 * One database per test file, emptied before each test. Typing the generated client as
 * `TemplateManagerPrismaClient` in `openDatabase` is itself a test: it fails to compile if the
 * structural client type drifts away from what Prisma generates.
 */

import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { afterAll, beforeAll, beforeEach, inject } from 'vitest';

import type { TemplateManagerPrismaClient } from '../prisma-client.js';
import { PrismaClient } from './generated/prisma/client.js';

const TABLES = [
  'managed_template_tag_link',
  'managed_template_status_history',
  'managed_template_tag',
  'managed_template',
];

export type TestDatabase = {
  prisma: PrismaClient;
  /** The same client, seen through the type the backend accepts. */
  client: TemplateManagerPrismaClient;
};

/** Registers the hooks that open, empty and close one database for the calling test file. */
export function useDatabase(): TestDatabase {
  const database = {} as TestDatabase;
  let pglite: PGlite;

  beforeAll(async () => {
    pglite = new PGlite();
    await pglite.exec(inject('schemaSql'));
    const prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
    const client: TemplateManagerPrismaClient = prisma;
    database.prisma = prisma;
    database.client = client;
  });

  beforeEach(async () => {
    await pglite.exec(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);
  });

  afterAll(async () => {
    await database.prisma?.$disconnect();
    await pglite?.close();
  });

  return database;
}
