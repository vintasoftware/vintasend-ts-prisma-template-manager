/**
 * Renders `prisma/schema.prisma` as SQL once per run, for every test file to load into its own
 * PGlite database. Diffing against an empty schema needs no database, so the tests need none
 * either: the SQL is always the schema as it stands, never a copy that drifted from it.
 */
import { execFileSync } from 'node:child_process';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    schemaSql: string;
  }
}

export default function setup(project: TestProject): void {
  const sql = execFileSync(
    'npx',
    [
      'prisma',
      'migrate',
      'diff',
      '--from-empty',
      '--to-schema',
      'prisma/schema.prisma',
      '--script',
    ],
    { cwd: project.config.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  if (!sql.includes('CREATE TABLE')) {
    throw new Error('prisma migrate diff produced no SQL for prisma/schema.prisma.');
  }
  project.provide('schemaSql', sql);
}
