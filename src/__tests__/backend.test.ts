/**
 * The storage seam's rules, checked against PostgreSQL.
 *
 * These follow the conformance suite `vintasend-managed-templates` runs against its in-memory
 * backend, plus what only a database has: soft deletes, foreign keys, and unique constraints.
 */

import {
  ManagedTemplateDeletionNotAllowedError,
  ManagedTemplateInvalidTagError,
  ManagedTemplateNoActiveVersionError,
  ManagedTemplateNotFoundError,
  ManagedTemplateTagAlreadyExistsError,
  ManagedTemplateTagNotFoundError,
} from 'vintasend-managed-templates';
import { beforeEach, describe, expect, it } from 'vitest';

import { PrismaTemplateManagerBackend } from '../prisma-template-manager-backend.js';
import { useDatabase } from './database.js';
import { createInput } from './fixtures.js';

const db = useDatabase();

let backend: PrismaTemplateManagerBackend;

beforeEach(() => {
  backend = new PrismaTemplateManagerBackend(db.client);
});

async function publish(key: string, version: number, changedBy: string | null = null) {
  await backend.createTemplateStatusUpdate({
    templateKey: key,
    version,
    status: 'active',
    changedBy,
  });
}

describe('versions', () => {
  it('starts a new template at version 1 in draft', async () => {
    const template = await backend.createTemplate(createInput('welcome'));

    expect(template).toMatchObject({ key: 'welcome', version: 1, status: 'draft', tags: [] });
    expect(typeof template.id).toBe('number');
  });

  it('copies the latest version forward and starts the copy in draft', async () => {
    await backend.createTemplate(createInput('welcome'));
    await publish('welcome', 1);

    const next = await backend.updateTemplate('welcome', { name: 'Welcome!' });

    expect(next).toMatchObject({ version: 2, status: 'draft', name: 'Welcome!' });
    expect(next.bodyTemplate).toBe('<p>hi</p>');
    expect(next.templateManagedBackend).toBe('prisma');
  });

  it('leaves the version it copied from exactly as it was', async () => {
    await backend.createTemplate(createInput('welcome'));
    await publish('welcome', 1);
    await backend.updateTemplate('welcome', { bodyTemplate: '<p>new</p>' });

    const first = await backend.getTemplate('welcome', 1);

    expect(first.status).toBe('active');
    expect(first.bodyTemplate).toBe('<p>hi</p>');
  });

  it('stores a blank subject or preheader as no value', async () => {
    const template = await backend.createTemplate(
      createInput('welcome', { subjectTemplate: '  ', preheaderTemplate: '' }),
    );

    expect(template.subjectTemplate).toBeNull();
    expect(template.preheaderTemplate).toBeNull();
  });

  it('carries an optional field forward on null and clears it on blank', async () => {
    await backend.createTemplate(createInput('welcome', { preheaderTemplate: 'Read me' }));

    const carried = await backend.updateTemplate('welcome', { subjectTemplate: null });
    const cleared = await backend.updateTemplate('welcome', { preheaderTemplate: ' ' });

    expect(carried.subjectTemplate).toBe('Hi');
    expect(carried.preheaderTemplate).toBe('Read me');
    expect(cleared.subjectTemplate).toBe('Hi');
    expect(cleared.preheaderTemplate).toBeNull();
  });

  it('reads the latest version, whatever its status, when no version is given', async () => {
    await backend.createTemplate(createInput('welcome'));
    await publish('welcome', 1);
    await backend.updateTemplate('welcome', {});

    expect((await backend.getTemplate('welcome')).version).toBe(2);
  });

  it('tells a missing key apart from a missing version', async () => {
    await backend.createTemplate(createInput('welcome'));

    await expect(backend.getTemplate('nope')).rejects.toThrow(
      new ManagedTemplateNotFoundError("No template with key 'nope' was found."),
    );
    await expect(backend.getTemplate('welcome', 7)).rejects.toThrow(
      new ManagedTemplateNotFoundError("Template 'welcome' has no version 7."),
    );
    await expect(backend.updateTemplate('nope', {})).rejects.toThrow(ManagedTemplateNotFoundError);
  });

  it('gives concurrent edits of one key distinct version numbers', async () => {
    await backend.createTemplate(createInput('welcome'));

    const versions = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => backend.updateTemplate('welcome', { name: `edit ${n}` })),
    );

    expect(versions.map((template) => template.version).sort()).toEqual([2, 3, 4, 5, 6]);
  });
});

describe('isAbstract', () => {
  it('is derived from the source on create and re-derived on update', async () => {
    const base = await backend.createTemplate(
      createInput('base', { bodyTemplate: '<main>{% managed_children %}</main>' }),
    );
    const concrete = await backend.updateTemplate('base', { bodyTemplate: '<main></main>' });

    expect(base.isAbstract).toBe(true);
    expect(concrete.isAbstract).toBe(false);
  });

  it('stores false for a source whose composition tags do not parse', async () => {
    const template = await backend.createTemplate(
      createInput('broken', { bodyTemplate: '{% managed_extends %}' }),
    );

    expect(template.isAbstract).toBe(false);
  });
});

describe('the version a send renders', () => {
  it('is the newest active version, skipping newer drafts', async () => {
    await backend.createTemplate(createInput('welcome'));
    await publish('welcome', 1);
    await backend.updateTemplate('welcome', {});
    await publish('welcome', 2);
    await backend.updateTemplate('welcome', {});

    expect((await backend.getActiveTemplate('welcome')).version).toBe(2);
  });

  it('tells "nothing published" apart from "never created"', async () => {
    await backend.createTemplate(createInput('welcome'));

    await expect(backend.getActiveTemplate('welcome')).rejects.toThrow(
      ManagedTemplateNoActiveVersionError,
    );
    await expect(backend.getActiveTemplate('nope')).rejects.toThrow(ManagedTemplateNotFoundError);
  });
});

describe('deleting a version', () => {
  it('soft-deletes a draft: reads skip it, the row and its history stay', async () => {
    await backend.createTemplate(createInput('welcome'));
    await backend.updateTemplate('welcome', {});
    await backend.createTemplateStatusUpdate({
      templateKey: 'welcome',
      version: 2,
      status: 'draft',
      changedBy: 'ana',
    });

    await backend.deleteTemplate('welcome');

    expect((await backend.getTemplate('welcome')).version).toBe(1);
    await expect(backend.getTemplate('welcome', 2)).rejects.toThrow(ManagedTemplateNotFoundError);
    expect((await backend.getAllTemplates()).map((t) => t.version)).toEqual([1]);
    const row = await db.prisma.managedTemplate.findUnique({
      where: { key_version: { key: 'welcome', version: 2 } },
    });
    expect(row?.deletedAt).toBeInstanceOf(Date);
    expect(await backend.getTemplateStatusHistory('welcome', 2)).toHaveLength(1);
  });

  it('never hands a deleted number out again', async () => {
    await backend.createTemplate(createInput('welcome'));
    await backend.updateTemplate('welcome', {});
    await backend.deleteTemplate('welcome', 2);

    expect((await backend.updateTemplate('welcome', {})).version).toBe(3);
  });

  it('continues numbering when a key whose versions were all deleted is created again', async () => {
    await backend.createTemplate(createInput('welcome'));
    await backend.deleteTemplate('welcome', 1);

    expect((await backend.createTemplate(createInput('welcome'))).version).toBe(2);
  });

  it('refuses a version that was ever published', async () => {
    await backend.createTemplate(createInput('welcome'));
    await publish('welcome', 1);
    await backend.createTemplateStatusUpdate({
      templateKey: 'welcome',
      version: 1,
      status: 'draft',
    });

    await expect(backend.deleteTemplate('welcome', 1)).rejects.toThrow(
      ManagedTemplateDeletionNotAllowedError,
    );
    expect((await backend.getTemplate('welcome', 1)).version).toBe(1);
  });

  it('deletes a published version when configured to', async () => {
    const permissive = new PrismaTemplateManagerBackend(db.client, {
      allowDeletingPublishedVersions: true,
    });
    await permissive.createTemplate(createInput('welcome'));
    await permissive.createTemplateStatusUpdate({
      templateKey: 'welcome',
      version: 1,
      status: 'active',
    });

    await permissive.deleteTemplate('welcome', 1);

    await expect(permissive.getTemplate('welcome')).rejects.toThrow(ManagedTemplateNotFoundError);
  });

  it('reports a missing version', async () => {
    await expect(backend.deleteTemplate('nope')).rejects.toThrow(ManagedTemplateNotFoundError);
  });
});

describe('status history', () => {
  it('records each change, oldest first, with who made it and the tenant', async () => {
    await backend.createTemplate(createInput('welcome', { tenant: 'acme' }));
    await publish('welcome', 1, 'ana');
    await backend.createTemplateStatusUpdate({
      templateKey: 'welcome',
      version: 1,
      status: 'inactive',
      changedBy: 'bruno',
    });

    const history = await backend.getTemplateStatusHistory('welcome');

    expect(history.map(({ status, changedBy, tenant }) => ({ status, changedBy, tenant }))).toEqual(
      [
        { status: 'active', changedBy: 'ana', tenant: 'acme' },
        { status: 'inactive', changedBy: 'bruno', tenant: 'acme' },
      ],
    );
    expect((await backend.getTemplate('welcome', 1)).status).toBe('inactive');
  });

  it('narrows to one version, and reads the whole key when none is given', async () => {
    await backend.createTemplate(createInput('welcome'));
    await publish('welcome', 1);
    await backend.updateTemplate('welcome', {});
    await publish('welcome', 2);

    expect(await backend.getTemplateStatusHistory('welcome', 2)).toHaveLength(1);
    expect(await backend.getTemplateStatusHistory('welcome')).toHaveLength(2);
  });

  it('refuses a status change for a version that does not exist', async () => {
    await expect(publish('nope', 1)).rejects.toThrow(ManagedTemplateNotFoundError);
    await expect(backend.getTemplateStatusHistory('nope')).rejects.toThrow(
      ManagedTemplateNotFoundError,
    );
  });

  it('starts a new version above a number that only survives in the history', async () => {
    await db.prisma.managedTemplateStatusHistory.create({
      data: { templateKey: 'welcome', version: 4, status: 'active' },
    });

    expect((await backend.createTemplate(createInput('welcome'))).version).toBe(5);
  });
});

describe('tags', () => {
  it('resolves texts to tags in order, once per slug, creating what is missing', async () => {
    const existing = await backend.createTag('Black Friday');

    const tags = await backend.getOrCreateTags(['Promo', 'black friday', 'Black-Friday ', 'promo']);

    expect(tags.map((tag) => tag.slug)).toEqual(['promo', 'black-friday']);
    expect(tags[1]?.id).toBe(existing.id);
    expect(await backend.getTags()).toHaveLength(2);
  });

  it('returns an archived tag as it is rather than bringing it back', async () => {
    await backend.createTag('Old');
    await backend.setTagStatus('old', 'archived');

    const [tag] = await backend.getOrCreateTags(['old']);

    expect(tag?.status).toBe('archived');
  });

  it('refuses a text with nothing to slugify, and creates nothing', async () => {
    await expect(backend.getOrCreateTags(['fine', '!!!'])).rejects.toThrow(
      ManagedTemplateInvalidTagError,
    );
    await expect(backend.createTag('   ')).rejects.toThrow(ManagedTemplateInvalidTagError);
    expect(await backend.getTags()).toEqual([]);
  });

  it('refuses an explicit create that collides with an existing slug', async () => {
    await backend.createTag('Black Friday');

    await expect(backend.createTag('black-friday')).rejects.toThrow(
      ManagedTemplateTagAlreadyExistsError,
    );
  });

  it('finds a tag by its slug or by the text behind it', async () => {
    const tag = await backend.createTag('Black Friday', 'acme');

    expect(await backend.getTag('black-friday')).toEqual(tag);
    expect(await backend.getTag('Black Friday')).toEqual(tag);
    expect(tag.tenant).toBe('acme');
    await expect(backend.getTag('nope')).rejects.toThrow(ManagedTemplateTagNotFoundError);
  });

  it('regenerates the slug on rename, suffixing it when the new slug is taken', async () => {
    await backend.createTag('Sale');
    const promo = await backend.createTag('Promo');
    await backend.createTemplate(createInput('welcome', { tags: ['Promo'] }));

    const renamed = await backend.updateTag('promo', 'SALE');

    expect(renamed).toMatchObject({ id: promo.id, text: 'SALE', slug: 'sale-2' });
    expect((await backend.getTemplateTags('welcome')).map((tag) => tag.slug)).toEqual(['sale-2']);
  });

  it('keeps its own slug on a rename that slugs the same', async () => {
    await backend.createTag('Sale');

    expect((await backend.updateTag('sale', 'SALE')).slug).toBe('sale');
  });

  it('archives a tag but keeps it on the templates carrying it', async () => {
    await backend.createTemplate(createInput('welcome', { tags: ['Promo'] }));

    await backend.setTagStatus('Promo', 'archived');

    expect((await backend.getTemplateTags('welcome'))[0]?.status).toBe('archived');
    expect(await backend.getFilteredTemplates({ includesAllTags: ['promo'] })).toHaveLength(1);
    await expect(backend.setTagStatus('nope', 'archived')).rejects.toThrow(
      ManagedTemplateTagNotFoundError,
    );
  });

  it('deletes a tag and removes it from every version carrying it', async () => {
    await backend.createTemplate(createInput('welcome', { tags: ['Promo', 'Sale'] }));
    await backend.updateTemplate('welcome', {});

    await backend.deleteTag('promo');

    expect((await backend.getTemplateTags('welcome', 1)).map((tag) => tag.slug)).toEqual(['sale']);
    expect((await backend.getTemplateTags('welcome', 2)).map((tag) => tag.slug)).toEqual(['sale']);
    await expect(backend.deleteTag('promo')).rejects.toThrow(ManagedTemplateTagNotFoundError);
  });

  it('lists tags by status, by a case-insensitive search of text or slug, and by tenant', async () => {
    await backend.createTag('Black Friday', 'acme');
    await backend.createTag('Cyber Monday', 'acme');
    await backend.createTag('Welcome', 'globex');
    await backend.setTagStatus('welcome', 'archived');

    const slugs = async (...args: Parameters<PrismaTemplateManagerBackend['getTags']>) =>
      (await backend.getTags(...args)).map((tag) => tag.slug);

    expect(await slugs()).toEqual(['black-friday', 'cyber-monday', 'welcome']);
    expect(await slugs(['archived'])).toEqual(['welcome']);
    expect(await slugs(null, 'FRIDAY')).toEqual(['black-friday']);
    expect(await slugs(null, 'cyber-mon')).toEqual(['cyber-monday']);
    expect(await slugs(null, null, 'acme')).toEqual(['black-friday', 'cyber-monday']);
    expect(await slugs(['active'], 'day', 'globex')).toEqual([]);
  });
});

describe('tagging templates', () => {
  it('keeps tags in the order they were given', async () => {
    const template = await backend.createTemplate(
      createInput('welcome', { tags: ['Zeta', 'Alpha', 'Mid'] }),
    );

    expect(template.tags.map((tag) => tag.slug)).toEqual(['zeta', 'alpha', 'mid']);
  });

  it('carries tags forward when an edit leaves them out, and clears them on []', async () => {
    await backend.createTemplate(createInput('welcome', { tags: ['Promo'] }));

    const carried = await backend.updateTemplate('welcome', {});
    const cleared = await backend.updateTemplate('welcome', { tags: [] });

    expect(carried.tags.map((tag) => tag.slug)).toEqual(['promo']);
    expect(cleared.tags).toEqual([]);
  });

  it('retags a version in place, without a new version or a status change', async () => {
    const created = await backend.createTemplate(createInput('welcome', { tags: ['Promo'] }));
    await publish('welcome', 1);
    const longAgo = new Date('2020-01-01T00:00:00.000Z');
    await db.prisma.managedTemplate.update({
      where: { id: created.id as number },
      data: { updatedAt: longAgo },
    });

    const retagged = await backend.setTemplateTags('welcome', ['Sale', 'Promo']);

    expect(retagged).toMatchObject({ id: created.id, version: 1, status: 'active' });
    expect(retagged.tags.map((tag) => tag.slug)).toEqual(['sale', 'promo']);
    expect(retagged.updatedAt.getTime()).toBeGreaterThan(longAgo.getTime());
    expect((await backend.getAllTemplates()).length).toBe(1);
  });

  it('retags a given version, and clears its tags on []', async () => {
    await backend.createTemplate(createInput('welcome', { tags: ['Promo'] }));
    await backend.updateTemplate('welcome', {});

    await backend.setTemplateTags('welcome', [], 1);

    expect(await backend.getTemplateTags('welcome', 1)).toEqual([]);
    expect((await backend.getTemplateTags('welcome', 2)).map((tag) => tag.slug)).toEqual(['promo']);
  });

  it('creates new tags under the template tenant', async () => {
    await backend.createTemplate(createInput('welcome', { tenant: 'acme', tags: ['Promo'] }));
    await backend.setTemplateTags('welcome', ['Sale']);

    expect((await backend.getTags(null, null, 'acme')).map((tag) => tag.slug)).toEqual([
      'promo',
      'sale',
    ]);
  });

  it('leaves the template untouched when a tag text is unusable', async () => {
    await backend.createTemplate(createInput('welcome', { tags: ['Promo'] }));

    await expect(backend.setTemplateTags('welcome', ['Sale', '***'])).rejects.toThrow(
      ManagedTemplateInvalidTagError,
    );
    await expect(backend.updateTemplate('welcome', { tags: ['***'] })).rejects.toThrow(
      ManagedTemplateInvalidTagError,
    );

    expect((await backend.getTemplateTags('welcome')).map((tag) => tag.slug)).toEqual(['promo']);
    expect((await backend.getTemplate('welcome')).version).toBe(1);
    expect((await backend.getTags()).map((tag) => tag.slug)).toEqual(['promo']);
  });
});

describe('queries', () => {
  async function seed() {
    await backend.createTemplate(createInput('welcome', { tags: ['Onboarding'] }));
    await publish('welcome', 1);
    await backend.updateTemplate('welcome', {});
    await backend.createTemplate(createInput('receipt', { tags: ['Billing', 'Onboarding'] }));
    await backend.createTemplate(
      createInput('base', { bodyTemplate: '<main>{% managed_children %}</main>' }),
    );
    await backend.createTemplateStatusUpdate({
      templateKey: 'base',
      version: 1,
      status: 'archived',
    });
  }

  const ids = (templates: { key: string; version: number }[]) =>
    templates.map((template) => `${template.key}@${template.version}`);

  it('lists every live version in insertion order', async () => {
    await seed();
    await backend.createTemplate(createInput('gone'));
    await backend.deleteTemplate('gone');

    expect(ids(await backend.getAllTemplates())).toEqual([
      'welcome@1',
      'welcome@2',
      'receipt@1',
      'base@1',
    ]);
  });

  it('lists by status', async () => {
    await seed();

    expect(ids(await backend.getTemplatesByStatus(['active', 'archived']))).toEqual([
      'welcome@1',
      'base@1',
    ]);
    expect(await backend.getTemplatesByStatus([])).toEqual([]);
  });

  it('answers mostRecentActiveVersion against the key, not the row', async () => {
    await seed();

    expect(ids(await backend.getFilteredTemplates({ mostRecentActiveVersion: true }))).toEqual([
      'welcome@2',
      'receipt@1',
    ]);
    expect(ids(await backend.getFilteredTemplates({ mostRecentActiveVersion: false }))).toEqual([
      'welcome@1',
      'base@1',
    ]);
  });

  it('filters on tags, flags, fields and logical groups', async () => {
    await seed();

    expect(
      ids(await backend.getFilteredTemplates({ includesAllTags: ['billing', 'Onboarding'] })),
    ).toEqual(['receipt@1']);
    expect(ids(await backend.getFilteredTemplates({ isAbstract: true }))).toEqual(['base@1']);
    expect(
      ids(
        await backend.getFilteredTemplates({
          or: [{ key: { lookup: 'startsWith', value: 'rec' } }, { status: 'active' }],
        }),
      ),
    ).toEqual(['welcome@1', 'receipt@1']);
  });

  it('declares every order, and sorts the whole result before cutting a page', async () => {
    await seed();
    const order = { field: 'key', direction: 'desc' } as const;

    const first = await backend.getPaginatedFilteredTemplates({}, 1, 2, order);
    const second = await backend.getPaginatedFilteredTemplates({}, 2, 2, order);

    expect(ids([...first, ...second])).toEqual(['welcome@1', 'welcome@2', 'receipt@1', 'base@1']);
    expect(ids(await backend.getPaginatedTemplates(2, 3))).toEqual(['base@1']);
    expect(backend.getFilterCapabilities()).toMatchObject({
      'orderBy.key': true,
      'orderBy.status': true,
      'orderBy.updatedAt': true,
    });
  });
});
