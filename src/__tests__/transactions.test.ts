/**
 * Retrying a write that lost a race on a unique constraint.
 *
 * PGlite has one connection, so it serializes transactions and a real race never happens in this
 * suite. The race is staged instead: a client whose transaction fails the way PostgreSQL fails it.
 */

import { describe, expect, it, vi } from 'vitest';

import type {
  TemplateManagerPrismaClient,
  TemplateManagerPrismaTransactionClient,
} from '../prisma-client.js';
import { PrismaTemplateManagerBackend } from '../prisma-template-manager-backend.js';
import { useDatabase } from './database.js';
import { createInput } from './fixtures.js';

const db = useDatabase();

/** The real client, with its next `failures` transactions failing with `error` before they run. */
function failingFirst(failures: number, error: unknown) {
  let remaining = failures;
  const $transaction = vi.fn(
    (work: (tx: TemplateManagerPrismaTransactionClient) => Promise<unknown>) => {
      if (remaining > 0) {
        remaining -= 1;
        return Promise.reject(error);
      }
      return db.client.$transaction(work);
    },
  );
  const client: TemplateManagerPrismaClient = {
    managedTemplate: db.client.managedTemplate,
    managedTemplateTag: db.client.managedTemplateTag,
    managedTemplateStatusHistory: db.client.managedTemplateStatusHistory,
    $transaction: $transaction as TemplateManagerPrismaClient['$transaction'],
  };
  return { client, $transaction };
}

const uniqueViolation = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

describe('a write that loses a race on a unique constraint', () => {
  it('is retried from the start of its transaction', async () => {
    const { client, $transaction } = failingFirst(2, uniqueViolation);
    const backend = new PrismaTemplateManagerBackend(client);

    const template = await backend.createTemplate(createInput('welcome'));

    expect(template.version).toBe(1);
    expect($transaction).toHaveBeenCalledTimes(3);
  });

  it('fails with the database error once the attempts run out', async () => {
    const { client, $transaction } = failingFirst(5, uniqueViolation);
    const backend = new PrismaTemplateManagerBackend(client, { transactionAttempts: 2 });

    await expect(backend.getOrCreateTags(['promo'])).rejects.toBe(uniqueViolation);
    expect($transaction).toHaveBeenCalledTimes(2);
  });

  it('is the only failure that is retried', async () => {
    const other = Object.assign(new Error('Foreign key constraint failed'), { code: 'P2003' });
    const { client, $transaction } = failingFirst(1, other);
    const backend = new PrismaTemplateManagerBackend(client);

    await expect(backend.createTag('promo')).rejects.toBe(other);
    expect($transaction).toHaveBeenCalledTimes(1);
  });
});

describe('what PostgreSQL reports through Prisma', () => {
  it('is the error code the retry looks for', async () => {
    await db.prisma.managedTemplateTag.create({ data: { text: 'Promo', slug: 'promo' } });

    await expect(
      db.prisma.managedTemplateTag.create({ data: { text: 'promo', slug: 'promo' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('rejects a second row for one version of a key', async () => {
    const backend = new PrismaTemplateManagerBackend(db.client);
    await backend.createTemplate(createInput('welcome'));
    const { tags: _tags, ...columns } = createInput('welcome');

    await expect(
      db.prisma.managedTemplate.create({ data: { ...columns, version: 1 } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});

describe('the client type', () => {
  it('accepts an extended client', () => {
    const extended = db.prisma.$extends({});
    const client: TemplateManagerPrismaClient = extended;

    expect(new PrismaTemplateManagerBackend(client)).toBeInstanceOf(PrismaTemplateManagerBackend);
  });
});
