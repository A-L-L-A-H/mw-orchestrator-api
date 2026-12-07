import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import {
  manifest as projectManifest,
  Project,
  ProjectTask,
  SyncLog,
  WebhookEvent,
} from '../src/index.js';

describe('@moonwitness/orm-project', () => {
  let db: Knex;

  beforeEach(() => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      pool: {
        afterCreate(
          connection: { pragma(sql: string): unknown },
          done: (error: Error | null, connection: unknown) => void
        ) {
          connection.pragma('foreign_keys = ON');
          done(null, connection);
        },
      },
    });
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('installs all 24 project_ tables, seeds idempotently, and enforces append-only logs', async () => {
    await installAddons(db, [baseManifest, projectManifest]);
    await installAddons(db, [baseManifest, projectManifest]);

    expect(projectManifest.models).toHaveLength(24);
    for (const model of projectManifest.models) {
      expect(model.tableName.startsWith('project_')).toBe(true);
      expect(await db.schema.hasTable(model.tableName)).toBe(true);
    }

    expect(await db(Project.tableName).count({ count: '*' }).first()).toMatchObject({ count: 1 });
    expect(await db(ProjectTask.tableName).count({ count: '*' }).first()).toMatchObject({
      count: 3,
    });

    const webhook = await db(WebhookEvent.tableName).first();
    expect(webhook).toBeDefined();
    await expect(
      db(WebhookEvent.tableName).where({ id: webhook.id }).update({ status: 'failed' })
    ).rejects.toThrow(/append-only/);
    await expect(db(WebhookEvent.tableName).where({ id: webhook.id }).delete()).rejects.toThrow(
      /append-only/
    );

    const syncLog = await db(SyncLog.tableName).first();
    expect(syncLog).toBeDefined();
    await expect(
      db(SyncLog.tableName).where({ id: syncLog.id }).update({ status: 'failed' })
    ).rejects.toThrow(/append-only/);
    await expect(db(SyncLog.tableName).where({ id: syncLog.id }).delete()).rejects.toThrow(
      /append-only/
    );
  }, 20000);
});
