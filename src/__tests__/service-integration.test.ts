/**
 * The backend under the service it is meant to sit beneath: service, composer and renderer over
 * PostgreSQL, because composition resolving against the store only works if reads behave the way
 * the composer expects.
 */

import type {
  AnyNotification,
  BaseLogger,
  BaseNotificationTemplateRenderer,
  ContextGenerator,
  EmailTemplate,
  JsonObject,
} from 'vintasend';
import {
  type ManagedEmailTemplateContent,
  ManagedTemplateDeletionNotAllowedError,
  ManagedTemplateEmailRenderer,
  ManagedTemplateRenderCheckError,
  ManagedTemplateService,
} from 'vintasend-managed-templates';
import { beforeEach, describe, expect, it } from 'vitest';

import { PrismaTemplateManagerBackend } from '../prisma-template-manager-backend.js';
import { useDatabase } from './database.js';
import { createInput } from './fixtures.js';

type TestConfig = {
  ContextMap: Record<string, ContextGenerator>;
  NotificationIdType: string;
  UserIdType: string;
};

/** Interpolates `{name}` placeholders — enough to prove the composed source reached the engine. */
class EchoEmailRenderer implements BaseNotificationTemplateRenderer<TestConfig, EmailTemplate> {
  logger: BaseLogger | null = null;

  injectLogger(logger: BaseLogger): void {
    this.logger = logger;
  }

  async renderFromTemplateContent(
    _notification: AnyNotification<TestConfig>,
    content: ManagedEmailTemplateContent,
    context: JsonObject,
  ): Promise<EmailTemplate> {
    const fill = (source: string): string =>
      source.replace(/\{(\w+)\}/g, (whole, key: string) => {
        const value = context[key];
        return value === undefined ? whole : String(value);
      });
    return { subject: fill(content.subject ?? ''), body: fill(content.body) };
  }

  async render(): Promise<EmailTemplate> {
    throw new Error('unused');
  }
}

function notification(
  bodyTemplate: string,
  pin: number | null = null,
): AnyNotification<TestConfig> {
  return {
    id: 'notification-1',
    userId: 'user-1',
    notificationType: 'EMAIL',
    title: 'Hi',
    bodyTemplate,
    contextName: 'test',
    contextParameters: {},
    sendAfter: null,
    subjectTemplate: null,
    extraParams: null,
    requestedTemplateVersion: pin,
  } as unknown as AnyNotification<TestConfig>;
}

const db = useDatabase();

let service: ManagedTemplateService<TestConfig, EmailTemplate>;

beforeEach(() => {
  const backend = new PrismaTemplateManagerBackend(db.client);
  service = new ManagedTemplateService(
    backend,
    new ManagedTemplateEmailRenderer<TestConfig>(backend, new EchoEmailRenderer()),
  );
});

describe('the whole stack over PostgreSQL', () => {
  it('publishes a template and renders it', async () => {
    await service.createTemplate(createInput('welcome', { bodyTemplate: '<p>Hi {name}</p>' }));
    await service.activate('welcome', null, 'ana');

    const result = await service.render(notification('welcome'), { name: 'Ana' });

    expect(result.version).toBe(1);
    expect(result.rendered).toEqual({ subject: 'Hi', body: '<p>Hi Ana</p>' });
  });

  it('resolves composition against the database before the engine runs', async () => {
    await service.createTemplate(
      createInput('base-email', {
        bodyTemplate: '<html>{% managed_children %}{% managed_include "footer" %}</html>',
        subjectTemplate: '[Acme] {% managed_children %}',
      }),
    );
    await service.createTemplate(createInput('footer', { bodyTemplate: '<footer>bye</footer>' }));
    await service.createTemplate(
      createInput('welcome', {
        bodyTemplate: '{% managed_extends "base-email" %}<p>Hi {name}</p>',
        subjectTemplate: '{% managed_extends "base-email" %}Welcome aboard',
      }),
    );
    await service.activate('base-email');
    await service.activate('footer');
    await service.activate('welcome');

    const result = await service.render(notification('welcome'), { name: 'Ana' });

    expect(result.rendered.body).toBe('<html><p>Hi Ana</p><footer>bye</footer></html>');
    expect(result.rendered.subject).toBe('[Acme] Welcome aboard');
  });

  it('renders the version a notification is pinned to, however many follow', async () => {
    await service.createTemplate(createInput('welcome', { bodyTemplate: 'v1' }));
    await service.updateTemplate('welcome', { bodyTemplate: 'v2' });

    const result = await service.render(notification('welcome', 1), {});

    expect(result.version).toBe(1);
    expect(result.rendered.body).toBe('v1');
  });

  it('previews draft parts and sends published ones', async () => {
    await service.createTemplate(
      createInput('base', { bodyTemplate: 'v1[{% managed_children %}]' }),
    );
    await service.activate('base');
    await service.updateTemplate('base', { bodyTemplate: 'v2[{% managed_children %}]' });
    await service.createTemplate(
      createInput('welcome', { bodyTemplate: '{% managed_extends "base" %}Hi {name}' }),
    );
    await service.activate('welcome');
    const welcome = await service.getTemplate('welcome');

    const preview = await service.renderStandalone(welcome, { name: 'Ana' }, { parts: 'latest' });
    const sent = await service.render(notification('welcome'), { name: 'Ana' });

    expect(preview.rendered.body).toBe('v2[Hi Ana]');
    expect(sent.rendered.body).toBe('v1[Hi Ana]');
  });

  it('lists one row per key by default', async () => {
    await service.createTemplate(createInput('welcome'));
    await service.updateTemplate('welcome', {});
    await service.createTemplate(createInput('receipt'));

    const listed = await service.getAllTemplates();

    expect(listed.map((template) => `${template.key}@${template.version}`).sort()).toEqual([
      'receipt@1',
      'welcome@2',
    ]);
  });

  it('walks the lifecycle and records it', async () => {
    await service.createTemplate(createInput('welcome'));
    await service.activate('welcome', 1, 'ana');
    await service.deactivate('welcome', 1, 'bruno');

    const history = await service.getStatusHistory('welcome');

    expect(history.map((record) => record.status)).toEqual(['inactive', 'active']);
    expect(history[0]?.changedBy).toBe('bruno');
  });

  it('deletes a draft and refuses a published version', async () => {
    await service.createTemplate(createInput('welcome'));
    await service.activate('welcome');
    await service.updateTemplate('welcome', {});

    await service.deleteTemplate('welcome', 2);

    await expect(service.deleteTemplate('welcome', 1)).rejects.toThrow(
      ManagedTemplateDeletionNotAllowedError,
    );
    expect((await service.getTemplateVersions('welcome')).map((t) => t.version)).toEqual([1]);
  });

  it('writes no status when the render check fails', async () => {
    // The base is a draft, so a send could not compose it.
    await service.createTemplate(createInput('base', { bodyTemplate: '[{% managed_children %}]' }));
    await service.createTemplate(
      createInput('welcome', { bodyTemplate: '{% managed_extends "base" %}Hi' }),
    );

    await expect(
      service.activate('welcome', 1, 'ana', { checkRender: { context: {} } }),
    ).rejects.toThrow(ManagedTemplateRenderCheckError);

    expect((await service.getTemplate('welcome', 1)).status).toBe('draft');
    expect(await service.getStatusHistory('welcome')).toEqual([]);
  });

  it('reports every filter and every order as supported', () => {
    const capabilities = service.getBackendSupportedFilterCapabilities();

    expect(Object.values(capabilities).every(Boolean)).toBe(true);
    expect(service.getSupportedOrderByFields()).toEqual([
      'key',
      'name',
      'version',
      'status',
      'createdAt',
      'updatedAt',
    ]);
  });

  it('pages without repeating or dropping a row', async () => {
    for (const key of ['charlie', 'alpha', 'bravo', 'delta']) {
      await service.createTemplate(createInput(key));
    }
    const order = { field: 'key', direction: 'asc' } as const;

    const first = await service.getPaginatedTemplates(1, 2, true, order);
    const second = await service.getPaginatedTemplates(2, 2, true, order);

    expect([...first, ...second].map((t) => t.key)).toEqual(['alpha', 'bravo', 'charlie', 'delta']);
  });

  it('finds templates by tag through the service', async () => {
    await service.createTemplate(createInput('welcome', { tags: ['Onboarding'] }));
    await service.createTemplate(createInput('receipt', { tags: ['Billing'] }));
    await service.addTemplateTags('receipt', ['Onboarding']);

    const found = await service.getTemplatesByTags(['onboarding']);

    expect(found.map((template) => template.key).sort()).toEqual(['receipt', 'welcome']);
  });
});
