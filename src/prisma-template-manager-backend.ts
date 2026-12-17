import {
  assertTemplateVersionDeletable,
  type BaseTemplateManagerBackend,
  blankToNull,
  isAbstract,
  MANAGED_TEMPLATE_ORDER_BY_FIELDS,
  type ManagedTemplate,
  type ManagedTemplateCreateInput,
  type ManagedTemplateFilter,
  type ManagedTemplateFilterCapabilities,
  ManagedTemplateInvalidTagError,
  ManagedTemplateNotFoundError,
  type ManagedTemplateOrderBy,
  type ManagedTemplateStatus,
  type ManagedTemplateStatusHistory,
  type ManagedTemplateTag,
  ManagedTemplateTagAlreadyExistsError,
  ManagedTemplateTagNotFoundError,
  type ManagedTemplateTagStatus,
  type ManagedTemplateUpdateInput,
  matchesTemplateFilter,
  nextAvailableSlug,
  noActiveVersion,
  normalizeTagText,
  orderByCapabilityKey,
  paginate,
  resolveUpdatedField,
  slugifyTag,
  sortTemplates,
} from 'vintasend-managed-templates';

import type {
  ManagedTemplateRowWithTags,
  ManagedTemplateTagRow,
  TemplateManagerPrismaClient,
  TemplateManagerPrismaTransactionClient,
  WithTagsInclude,
} from './prisma-client.js';

type Tx = TemplateManagerPrismaTransactionClient;

const withTags: WithTagsInclude = {
  tagLinks: { include: { tag: true }, orderBy: { position: 'asc' } },
};

/** Rows a read can see: a deleted version keeps its row, with `deletedAt` set. */
const live = { deletedAt: null } as const;

/** Prisma's error codes for a unique-constraint violation and a missing record. */
const UNIQUE_VIOLATION = 'P2002';
const RECORD_NOT_FOUND = 'P2025';

export const DEFAULT_TRANSACTION_ATTEMPTS = 3;

export type PrismaTemplateManagerBackendOptions = {
  /**
   * Lets `deleteTemplate` remove a version that was published. Off by default: only a version
   * that was never published may be deleted (see `isTemplateVersionDeletable`).
   * `ManagedTemplateService` checks the rule too, under its own option of the same name.
   */
  allowDeletingPublishedVersions?: boolean;
  /**
   * How many times a write is tried when it loses a race on a unique constraint: two edits of
   * one key taking the same version number, or two writers creating the same tag slug. The retry
   * re-reads, so it takes the next free number or finds the tag the other writer created.
   * Defaults to {@link DEFAULT_TRANSACTION_ATTEMPTS}.
   */
  transactionAttempts?: number;
};

/**
 * Stores managed notification templates in PostgreSQL through Prisma.
 *
 * It follows the rules of `InMemoryTemplateManagerBackend` from `vintasend-managed-templates`:
 * an edit inserts the next version as a draft, retagging edits a version in place, a version
 * number is never handed out twice, and only a never-published version may be deleted.
 *
 * Choices of its own:
 *
 * - **Deleting a version is a soft delete.** The row stays with `deletedAt` set and every read
 *   skips it, so its number is never handed out again and it can be restored by clearing the
 *   column. Deleting a *tag* is a hard delete, because the seam defines it as irreversible.
 * - **Filters, ordering and pagination run in memory** over the live rows, with the package's own
 *   `matchesTemplateFilter` and `sortTemplates`. Template stores hold tens to hundreds of rows, so
 *   this is cheap and agrees with every other backend on every filter. Move filters into SQL if
 *   the table grows past a few thousand rows.
 * - **Races are settled by the database.** `(key, version)` and the tag slug are unique columns;
 *   a write that loses a race on one is retried from the start of its transaction.
 */
export class PrismaTemplateManagerBackend implements BaseTemplateManagerBackend {
  private readonly allowDeletingPublishedVersions: boolean;

  private readonly transactionAttempts: number;

  constructor(
    private readonly prisma: TemplateManagerPrismaClient,
    options: PrismaTemplateManagerBackendOptions = {},
  ) {
    this.allowDeletingPublishedVersions = options.allowDeletingPublishedVersions ?? false;
    this.transactionAttempts = Math.max(
      1,
      options.transactionAttempts ?? DEFAULT_TRANSACTION_ATTEMPTS,
    );
  }

  // -------------------------------------------------------------------------------------------
  // Templates
  // -------------------------------------------------------------------------------------------

  async createTemplate(data: ManagedTemplateCreateInput): Promise<ManagedTemplate> {
    return this.transaction(async (tx) => {
      const tags = await this.resolveTags(tx, data.tags ?? [], data.tenant);
      const sources = {
        bodyTemplate: data.bodyTemplate,
        subjectTemplate: blankToNull(data.subjectTemplate),
        preheaderTemplate: blankToNull(data.preheaderTemplate),
      };
      const row = await tx.managedTemplate.create({
        data: {
          key: data.key,
          // 1 for a key never seen; a key whose versions were all deleted starts above every
          // number it used before. Refusing a key that still has versions is the service's job.
          version: await this.nextVersion(tx, data.key),
          name: data.name,
          description: data.description,
          templateManagedBackend: data.templateManagedBackend,
          ...sources,
          status: 'draft',
          tenant: data.tenant,
          isAbstract: deriveIsAbstract(sources),
          tagLinks: { create: linksTo(tags) },
        },
        include: withTags,
      });
      return toTemplate(row);
    });
  }

  async getTemplate(templateKey: string, version: number | null = null): Promise<ManagedTemplate> {
    return toTemplate(await this.requireTemplate(this.prisma, templateKey, version));
  }

  async getActiveTemplate(templateKey: string): Promise<ManagedTemplate> {
    const active = await this.prisma.managedTemplate.findFirst({
      where: { ...live, key: templateKey, status: 'active' },
      orderBy: { version: 'desc' },
      include: withTags,
    });
    if (active) {
      return toTemplate(active);
    }
    // Tells "never created" apart from "nothing published".
    await this.requireTemplate(this.prisma, templateKey, null);
    throw noActiveVersion(templateKey);
  }

  async updateTemplate(
    templateKey: string,
    data: ManagedTemplateUpdateInput,
  ): Promise<ManagedTemplate> {
    return this.transaction(async (tx) => {
      const previous = await this.requireTemplate(tx, templateKey, null);
      // Resolved before the insert so an unusable tag text fails the whole update rather than
      // leaving a new version behind with the wrong labels.
      const tags =
        data.tags === undefined || data.tags === null
          ? previous.tagLinks.map((link) => link.tag)
          : await this.resolveTags(tx, data.tags, previous.tenant);
      const sources = {
        bodyTemplate: data.bodyTemplate || previous.bodyTemplate,
        subjectTemplate: resolveUpdatedField(data.subjectTemplate, previous.subjectTemplate),
        preheaderTemplate: resolveUpdatedField(data.preheaderTemplate, previous.preheaderTemplate),
      };
      const row = await tx.managedTemplate.create({
        data: {
          key: previous.key,
          // Not `previous.version + 1`: a deleted version above it keeps its number.
          version: await this.nextVersion(tx, previous.key),
          name: data.name || previous.name,
          description: data.description ?? previous.description,
          templateManagedBackend: previous.templateManagedBackend,
          ...sources,
          // A copy nobody has reviewed does not inherit "published".
          status: 'draft',
          tenant: previous.tenant,
          isAbstract: deriveIsAbstract(sources),
          tagLinks: { create: linksTo(tags) },
        },
        include: withTags,
      });
      return toTemplate(row);
    });
  }

  /** Soft-deletes one never-published version. Its status history is kept. */
  async deleteTemplate(templateKey: string, version: number | null = null): Promise<void> {
    await this.transaction(async (tx) => {
      const row = await this.requireTemplate(tx, templateKey, version);
      if (!this.allowDeletingPublishedVersions) {
        assertTemplateVersionDeletable(
          toTemplate(row),
          await this.historyOf(tx, templateKey, row.version),
        );
      }
      await tx.managedTemplate.update({
        where: { id: row.id },
        data: { deletedAt: new Date() },
        include: withTags,
      });
    });
  }

  async createTemplateStatusUpdate(params: {
    templateKey: string;
    version: number;
    status: ManagedTemplateStatus;
    changedBy?: string | null;
  }): Promise<void> {
    await this.transaction(async (tx) => {
      const row = await this.requireTemplate(tx, params.templateKey, params.version);
      await tx.managedTemplate.update({
        where: { id: row.id },
        data: { status: params.status },
        include: withTags,
      });
      await tx.managedTemplateStatusHistory.create({
        data: {
          templateKey: params.templateKey,
          version: params.version,
          status: params.status,
          changedBy: params.changedBy ?? null,
          tenant: row.tenant,
        },
      });
    });
  }

  /** Oldest change first, as the service expects. */
  async getTemplateStatusHistory(
    templateKey: string,
    version: number | null = null,
  ): Promise<ManagedTemplateStatusHistory[]> {
    await this.requireTemplate(this.prisma, templateKey, null);
    return this.historyOf(this.prisma, templateKey, version);
  }

  // -------------------------------------------------------------------------------------------
  // Tags
  // -------------------------------------------------------------------------------------------

  async getOrCreateTags(
    texts: string[],
    tenant: string | null = null,
  ): Promise<ManagedTemplateTag[]> {
    const rows = await this.transaction((tx) => this.resolveTags(tx, texts, tenant));
    return rows.map(toTag);
  }

  async createTag(text: string, tenant: string | null = null): Promise<ManagedTemplateTag> {
    const cleaned = cleanTagText(text);
    const slug = slugifyTag(cleaned);
    return this.transaction(async (tx) => {
      if (await tx.managedTemplateTag.findUnique({ where: { slug } })) {
        throw new ManagedTemplateTagAlreadyExistsError(`A tag with slug '${slug}' already exists.`);
      }
      return toTag(await this.insertTag(tx, cleaned, tenant));
    });
  }

  async getTag(slug: string): Promise<ManagedTemplateTag> {
    return toTag(await this.requireTag(this.prisma, slug));
  }

  async updateTag(slug: string, text: string): Promise<ManagedTemplateTag> {
    const cleaned = cleanTagText(text);
    return this.transaction(async (tx) => {
      const tag = await this.requireTag(tx, slug);
      const newSlug = await nextAvailableSlug(slugifyTag(cleaned), async (candidate) => {
        const other = await tx.managedTemplateTag.findUnique({ where: { slug: candidate } });
        return other !== null && other.id !== tag.id;
      });
      return toTag(
        await tx.managedTemplateTag.update({
          where: { slug: tag.slug },
          data: { text: cleaned, slug: newSlug },
        }),
      );
    });
  }

  async setTagStatus(slug: string, status: ManagedTemplateTagStatus): Promise<ManagedTemplateTag> {
    return toTag(
      await this.orTagNotFound(slug, () =>
        this.prisma.managedTemplateTag.update({
          where: { slug: slugifyTag(slug) },
          data: { status },
        }),
      ),
    );
  }

  /** Removes the tag and, through the foreign key, its links to every template version. */
  async deleteTag(slug: string): Promise<void> {
    await this.orTagNotFound(slug, () =>
      this.prisma.managedTemplateTag.delete({ where: { slug: slugifyTag(slug) } }),
    );
  }

  async getTags(
    status: ManagedTemplateTagStatus[] | null = null,
    search: string | null = null,
    tenant: string | null = null,
  ): Promise<ManagedTemplateTag[]> {
    const rows = await this.prisma.managedTemplateTag.findMany({
      where: {
        ...(status === null ? {} : { status: { in: status } }),
        ...(tenant === null ? {} : { tenant }),
        ...(search === null
          ? {}
          : {
              OR: [
                { text: { contains: search, mode: 'insensitive' } },
                { slug: { contains: search, mode: 'insensitive' } },
              ],
            }),
      },
      orderBy: { id: 'asc' },
    });
    return rows.map(toTag);
  }

  async getTemplateTags(
    templateKey: string,
    version: number | null = null,
  ): Promise<ManagedTemplateTag[]> {
    return toTemplate(await this.requireTemplate(this.prisma, templateKey, version)).tags;
  }

  /** Retagging edits the version in place: tags are how a template is found, not what it renders. */
  async setTemplateTags(
    templateKey: string,
    tags: string[],
    version: number | null = null,
  ): Promise<ManagedTemplate> {
    return this.transaction(async (tx) => {
      const row = await this.requireTemplate(tx, templateKey, version);
      const resolved = await this.resolveTags(tx, tags, row.tenant);
      return toTemplate(
        await tx.managedTemplate.update({
          where: { id: row.id },
          data: {
            // Set explicitly: a write that touches only the links is still a change to the row.
            updatedAt: new Date(),
            tagLinks: { deleteMany: {}, create: linksTo(resolved) },
          },
          include: withTags,
        }),
      );
    });
  }

  // -------------------------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------------------------

  async getAllTemplates(): Promise<ManagedTemplate[]> {
    const rows = await this.prisma.managedTemplate.findMany({
      where: live,
      orderBy: { id: 'asc' },
      include: withTags,
    });
    return rows.map(toTemplate);
  }

  async getTemplatesByStatus(status: ManagedTemplateStatus[]): Promise<ManagedTemplate[]> {
    const rows = await this.prisma.managedTemplate.findMany({
      where: { ...live, status: { in: status } },
      orderBy: { id: 'asc' },
      include: withTags,
    });
    return rows.map(toTemplate);
  }

  async getFilteredTemplates(filters: ManagedTemplateFilter): Promise<ManagedTemplate[]> {
    const all = await this.getAllTemplates();
    const byKey = new Map<string, ManagedTemplate[]>();
    for (const template of all) {
      const versions = byKey.get(template.key);
      if (versions) {
        versions.push(template);
      } else {
        byKey.set(template.key, [template]);
      }
    }
    return all.filter((template) =>
      matchesTemplateFilter(template, filters, {
        versionsOfKey: (key) => byKey.get(key) ?? [],
      }),
    );
  }

  /** Every `orderBy.*` key: results are sorted as a whole before a page is cut from them. */
  getFilterCapabilities(): ManagedTemplateFilterCapabilities {
    return Object.fromEntries(
      MANAGED_TEMPLATE_ORDER_BY_FIELDS.map((field) => [orderByCapabilityKey(field), true]),
    );
  }

  async getPaginatedTemplates(
    page: number,
    pageSize: number,
    orderBy?: ManagedTemplateOrderBy,
  ): Promise<ManagedTemplate[]> {
    return paginate(sortTemplates(await this.getAllTemplates(), orderBy), page, pageSize);
  }

  async getPaginatedFilteredTemplates(
    filters: ManagedTemplateFilter,
    page: number,
    pageSize: number,
    orderBy?: ManagedTemplateOrderBy,
  ): Promise<ManagedTemplate[]> {
    return paginate(
      sortTemplates(await this.getFilteredTemplates(filters), orderBy),
      page,
      pageSize,
    );
  }

  // -------------------------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------------------------

  /**
   * Run `work` in a transaction, starting over when it loses a race on a unique constraint.
   *
   * PostgreSQL aborts a transaction at its first error, so the retry has to be of the whole
   * transaction, never of the one statement that failed.
   */
  private async transaction<R>(work: (tx: Tx) => Promise<R>): Promise<R> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.prisma.$transaction(work);
      } catch (error) {
        if (attempt >= this.transactionAttempts || !hasPrismaCode(error, UNIQUE_VIOLATION)) {
          throw error;
        }
      }
    }
  }

  /** The newest live version when `version` is null. */
  private async requireTemplate(
    client: Tx,
    templateKey: string,
    version: number | null,
  ): Promise<ManagedTemplateRowWithTags> {
    const row = await client.managedTemplate.findFirst({
      where: { ...live, key: templateKey, ...(version === null ? {} : { version }) },
      orderBy: { version: 'desc' },
      include: withTags,
    });
    if (!row) {
      throw new ManagedTemplateNotFoundError(describeMissing(templateKey, version));
    }
    return row;
  }

  /**
   * One above the highest number the key has ever had: live, deleted, or only in its status
   * history. A reused number would inherit the old version's history and pinned notifications.
   */
  private async nextVersion(tx: Tx, templateKey: string): Promise<number> {
    const rows = await tx.managedTemplate.aggregate({
      where: { key: templateKey },
      _max: { version: true },
    });
    const history = await tx.managedTemplateStatusHistory.aggregate({
      where: { templateKey },
      _max: { version: true },
    });
    return Math.max(rows._max.version ?? 0, history._max.version ?? 0) + 1;
  }

  private async historyOf(
    client: Tx,
    templateKey: string,
    version: number | null,
  ): Promise<ManagedTemplateStatusHistory[]> {
    const rows = await client.managedTemplateStatusHistory.findMany({
      where: { templateKey, ...(version === null ? {} : { version }) },
      orderBy: { id: 'asc' },
    });
    return rows.map((row) => ({
      templateKey: row.templateKey,
      version: row.version,
      status: row.status,
      createdAt: row.createdAt,
      changedBy: row.changedBy,
      tenant: row.tenant,
    }));
  }

  private async requireTag(client: Tx, slug: string): Promise<ManagedTemplateTagRow> {
    const tag = await client.managedTemplateTag.findUnique({ where: { slug: slugifyTag(slug) } });
    if (!tag) {
      throw tagNotFound(slug);
    }
    return tag;
  }

  /** Runs a write addressed by slug, turning Prisma's "no such record" into the seam's error. */
  private async orTagNotFound<R>(slug: string, write: () => PromiseLike<R>): Promise<R> {
    try {
      return await write();
    } catch (error) {
      if (hasPrismaCode(error, RECORD_NOT_FOUND)) {
        throw tagNotFound(slug);
      }
      throw error;
    }
  }

  private async insertTag(
    tx: Tx,
    text: string,
    tenant: string | null,
  ): Promise<ManagedTemplateTagRow> {
    const slug = await nextAvailableSlug(
      slugifyTag(text),
      async (candidate) =>
        (await tx.managedTemplateTag.findUnique({ where: { slug: candidate } })) !== null,
    );
    return tx.managedTemplateTag.create({ data: { text, slug, tenant } });
  }

  /**
   * One tag per distinct text, in order, creating the missing ones. An existing tag is returned
   * as it is, so reusing an archived tag does not restore it.
   */
  private async resolveTags(
    tx: Tx,
    texts: readonly string[],
    tenant: string | null,
  ): Promise<ManagedTemplateTagRow[]> {
    const resolved: ManagedTemplateTagRow[] = [];
    for (const text of texts) {
      const cleaned = cleanTagText(text);
      const slug = slugifyTag(cleaned);
      if (resolved.some((tag) => tag.slug === slug)) {
        continue;
      }
      const existing = await tx.managedTemplateTag.findUnique({ where: { slug } });
      resolved.push(existing ?? (await this.insertTag(tx, cleaned, tenant)));
    }
    return resolved;
  }
}

function hasPrismaCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function cleanTagText(text: string): string {
  const cleaned = normalizeTagText(text);
  if (!cleaned || !slugifyTag(cleaned)) {
    throw new ManagedTemplateInvalidTagError(
      `Tag text ${JSON.stringify(text)} has no characters that can be turned into a slug.`,
    );
  }
  return cleaned;
}

/** A source whose composition tags don't parse has no answer; store `false` instead of failing. */
function deriveIsAbstract(
  sources: Pick<ManagedTemplate, 'bodyTemplate' | 'subjectTemplate' | 'preheaderTemplate'>,
): boolean {
  try {
    return isAbstract(sources);
  } catch {
    return false;
  }
}

function linksTo(tags: readonly ManagedTemplateTagRow[]): { tagId: number; position: number }[] {
  return tags.map((tag, position) => ({ tagId: tag.id, position }));
}

function describeMissing(templateKey: string, version: number | null): string {
  return version === null
    ? `No template with key '${templateKey}' was found.`
    : `Template '${templateKey}' has no version ${version}.`;
}

function tagNotFound(slug: string): ManagedTemplateTagNotFoundError {
  return new ManagedTemplateTagNotFoundError(`No tag with slug '${slug}' was found.`);
}

function toTag(row: ManagedTemplateTagRow): ManagedTemplateTag {
  return {
    id: row.id,
    text: row.text,
    slug: row.slug,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    tenant: row.tenant,
  };
}

function toTemplate(row: ManagedTemplateRowWithTags): ManagedTemplate {
  return {
    id: row.id,
    key: row.key,
    version: row.version,
    name: row.name,
    description: row.description,
    templateManagedBackend: row.templateManagedBackend,
    bodyTemplate: row.bodyTemplate,
    subjectTemplate: row.subjectTemplate,
    preheaderTemplate: row.preheaderTemplate,
    status: row.status,
    tenant: row.tenant,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    tags: row.tagLinks.map((link) => toTag(link.tag)),
    isAbstract: row.isAbstract,
  };
}
