/**
 * The slice of a generated Prisma client this backend uses, written out structurally.
 *
 * A library cannot import the application's generated client: it is generated into the
 * application, from the application's schema, wherever the application put it. So the backend is
 * typed against the calls it makes instead, with argument types narrow enough that TypeScript can
 * check a real `PrismaClient` against them. Pass the client you already have; if your schema has
 * the models from `prisma/schema.prisma`, it fits.
 *
 * The row types are what those calls return. They are also exported for code that reads the
 * tables directly.
 */

import type { ManagedTemplateStatus, ManagedTemplateTagStatus } from 'vintasend-managed-templates';

export type ManagedTemplateTagRow = {
  id: number;
  text: string;
  slug: string;
  status: ManagedTemplateTagStatus;
  tenant: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type ManagedTemplateRow = {
  id: number;
  key: string;
  version: number;
  name: string;
  description: string;
  templateManagedBackend: string;
  bodyTemplate: string;
  subjectTemplate: string | null;
  preheaderTemplate: string | null;
  status: ManagedTemplateStatus;
  tenant: string | null;
  isAbstract: boolean;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
};

/** A template row read with its tags, in the order they were given. */
export type ManagedTemplateRowWithTags = ManagedTemplateRow & {
  tagLinks: { tag: ManagedTemplateTagRow }[];
};

export type ManagedTemplateStatusHistoryRow = {
  id: number;
  templateKey: string;
  version: number;
  status: ManagedTemplateStatus;
  changedBy: string | null;
  tenant: string | null;
  createdAt: Date;
};

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

/** Every template read carries this, so every one of them returns the tags in order. */
export type WithTagsInclude = {
  tagLinks: { include: { tag: true }; orderBy: { position: 'asc' } };
};

type TemplateWhere = {
  /** Always `null` on a read: a deleted version is skipped everywhere. */
  deletedAt?: null;
  key?: string;
  version?: number;
  status?: ManagedTemplateStatus | { in: ManagedTemplateStatus[] };
};

type TagLinkCreate = { tagId: number; position: number };

type TemplateCreateData = {
  key: string;
  version: number;
  name: string;
  description: string;
  templateManagedBackend: string;
  bodyTemplate: string;
  subjectTemplate: string | null;
  preheaderTemplate: string | null;
  status: ManagedTemplateStatus;
  tenant: string | null;
  isAbstract: boolean;
  tagLinks: { create: TagLinkCreate[] };
};

type TemplateUpdateData = {
  status?: ManagedTemplateStatus;
  deletedAt?: Date;
  updatedAt?: Date;
  tagLinks?: { deleteMany: Record<string, never>; create: TagLinkCreate[] };
};

type InsensitiveContains = { contains: string; mode: 'insensitive' };

type TagWhere = {
  status?: { in: ManagedTemplateTagStatus[] };
  tenant?: string;
  OR?: ({ text: InsensitiveContains } | { slug: InsensitiveContains })[];
};

// ---------------------------------------------------------------------------------------------
// Delegates
// ---------------------------------------------------------------------------------------------

export interface ManagedTemplateDelegate {
  findFirst(args: {
    where: TemplateWhere;
    orderBy: { version: 'desc' };
    include: WithTagsInclude;
  }): PromiseLike<ManagedTemplateRowWithTags | null>;
  findMany(args: {
    where: TemplateWhere;
    orderBy: { id: 'asc' };
    include: WithTagsInclude;
  }): PromiseLike<ManagedTemplateRowWithTags[]>;
  create(args: {
    data: TemplateCreateData;
    include: WithTagsInclude;
  }): PromiseLike<ManagedTemplateRowWithTags>;
  update(args: {
    where: { id: number };
    data: TemplateUpdateData;
    include: WithTagsInclude;
  }): PromiseLike<ManagedTemplateRowWithTags>;
  aggregate(args: {
    where: { key: string };
    _max: { version: true };
  }): PromiseLike<{ _max: { version: number | null } }>;
}

export interface ManagedTemplateTagDelegate {
  findUnique(args: { where: { slug: string } }): PromiseLike<ManagedTemplateTagRow | null>;
  findMany(args: { where: TagWhere; orderBy: { id: 'asc' } }): PromiseLike<ManagedTemplateTagRow[]>;
  create(args: {
    data: { text: string; slug: string; tenant: string | null };
  }): PromiseLike<ManagedTemplateTagRow>;
  update(args: {
    where: { slug: string };
    data: { text?: string; slug?: string; status?: ManagedTemplateTagStatus };
  }): PromiseLike<ManagedTemplateTagRow>;
  delete(args: { where: { slug: string } }): PromiseLike<ManagedTemplateTagRow>;
}

export interface ManagedTemplateStatusHistoryDelegate {
  findMany(args: {
    where: { templateKey: string; version?: number };
    orderBy: { id: 'asc' };
  }): PromiseLike<ManagedTemplateStatusHistoryRow[]>;
  create(args: {
    data: {
      templateKey: string;
      version: number;
      status: ManagedTemplateStatus;
      changedBy: string | null;
      tenant: string | null;
    };
  }): PromiseLike<ManagedTemplateStatusHistoryRow>;
  aggregate(args: {
    where: { templateKey: string };
    _max: { version: true };
  }): PromiseLike<{ _max: { version: number | null } }>;
}

/** What a transaction hands its callback: the same delegates, bound to one connection. */
export interface TemplateManagerPrismaTransactionClient {
  managedTemplate: ManagedTemplateDelegate;
  managedTemplateTag: ManagedTemplateTagDelegate;
  managedTemplateStatusHistory: ManagedTemplateStatusHistoryDelegate;
}

/** A `PrismaClient` (or an extended one) whose schema has the managed-template models. */
export interface TemplateManagerPrismaClient extends TemplateManagerPrismaTransactionClient {
  $transaction<R>(fn: (tx: TemplateManagerPrismaTransactionClient) => Promise<R>): Promise<R>;
}
