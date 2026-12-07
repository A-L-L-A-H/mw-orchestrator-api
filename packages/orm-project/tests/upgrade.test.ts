import { afterEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { Environment, Registry, installAddons, registerView, resolveViews } from '@moonwitness/orm';
import { defineAddon } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as projectManifest } from '../src/index.js';

const addonV1 = defineAddon({
  name: 'project',
  version: '1.0.0',
  depends: [...(projectManifest.depends ?? [])],
  models: [...projectManifest.models],
  data: projectManifest.data,
  views: projectManifest.views,
  menus: projectManifest.menus,
  setup: projectManifest.setup,
});

const addonV2 = (upgrade: NonNullable<ReturnType<typeof defineAddon>['upgrade']>) =>
  defineAddon({
    name: 'project',
    version: '1.1.0',
    depends: [...(projectManifest.depends ?? [])],
    models: [...projectManifest.models],
    data: projectManifest.data,
    views: projectManifest.views,
    menus: projectManifest.menus,
    setup: projectManifest.setup,
    upgrade,
  });

function createDatabase(): Knex {
  return knex({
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
}

function scopedEnvironment(): Environment {
  Registry.clear();
  for (const model of [...baseManifest.models, ...projectManifest.models]) Registry.register(model);
  for (const view of projectManifest.views ?? []) registerView(view);
  return new Environment();
}

describe('project addon upgrade 1.0.0 -> 1.1.0', () => {
  let db: Knex;

  afterEach(async () => {
    if (db) await db.destroy();
  });

  it('adds a column in a transactional migration and preserves seeded data', async () => {
    db = createDatabase();
    await installAddons(db, [baseManifest, addonV1]);

    const before = await seededCounts(db);
    const upgradeRan: string[] = [];
    const upgraded = addonV2({
      '1.0.0': async (trx) => {
        upgradeRan.push('started');
        expect(await trx.schema.hasColumn('project_projects', 'upgrade_note')).toBe(false);
        await trx.schema.alterTable('project_projects', (table) => {
          table.string('upgrade_note').defaultTo('migrated');
        });
        await trx('project_projects').update({ upgrade_note: 'migrated-from-1.0.0' });
        await trx.schema.createTable('project_upgrade_metadata', (table) => {
          table.increments('id').primary();
          table.string('name').notNullable().unique();
          table.boolean('active').notNullable().defaultTo(true);
          table.timestamp('create_date').notNullable().defaultTo(trx.fn.now());
          table.timestamp('write_date').notNullable().defaultTo(trx.fn.now());
          table.integer('create_uid').nullable();
          table.integer('write_uid').nullable();
        });
        await trx('project_upgrade_metadata').insert({ name: 'upgrade-1.1.0-complete' });
        upgradeRan.push('completed');
      },
    });

    await installAddons(db, [baseManifest, upgraded]);

    expect(upgradeRan).toEqual(['started', 'completed']);
    expect(await db.schema.hasColumn('project_projects', 'upgrade_note')).toBe(true);
    expect(await db('project_projects').first('upgrade_note')).toMatchObject({
      upgrade_note: 'migrated-from-1.0.0',
    });
    expect(await db('project_upgrade_metadata').first('name')).toMatchObject({
      name: 'upgrade-1.1.0-complete',
    });
    expect(await db('_orm_addons').where({ name: 'project' }).first('version')).toMatchObject({
      version: '1.1.0',
    });
    expect(await seededCounts(db)).toEqual(before);

    const env = scopedEnvironment();
    expect(env.get('project.project').modelName).toBe('project.project');
    expect(resolveViews(env.get('project.project')).model).toBe('project.project');

    await installAddons(db, [baseManifest, upgraded]);
    expect(upgradeRan).toEqual(['started', 'completed']);
    expect(await db('_orm_addons').where({ name: 'project' }).first('version')).toMatchObject({
      version: '1.1.0',
    });
  });

  it('rolls back the schema change, data mutation, and version when the migration fails', async () => {
    db = createDatabase();
    await installAddons(db, [baseManifest, addonV1]);

    const before = await seededCounts(db);
    const original = await db('project_projects').where({ name: 'MoonWitness' }).first('name');
    const failing = addonV2({
      '1.0.0': async (trx) => {
        await trx.schema.alterTable('project_projects', (table) => {
          table.string('upgrade_note');
        });
        await trx('project_projects').update({ name: 'mutation that must roll back' });
        await trx.schema.createTable('project_upgrade_metadata_marker', (table) => {
          table.increments('id').primary();
        });
        await trx('project_upgrade_metadata_marker').insert({ id: 1 });
        throw new Error('injected project upgrade failure');
      },
    });

    await expect(installAddons(db, [baseManifest, failing])).rejects.toThrow(
      'injected project upgrade failure'
    );

    expect(await db.schema.hasColumn('project_projects', 'upgrade_note')).toBe(false);
    expect(await db.schema.hasTable('project_upgrade_metadata')).toBe(false);
    expect(await db.schema.hasTable('project_upgrade_metadata_marker')).toBe(false);
    expect(await db('project_projects').where({ name: 'MoonWitness' }).first('name')).toEqual(
      original
    );
    expect(await db('_orm_addons').where({ name: 'project' }).first('version')).toMatchObject({
      version: '1.0.0',
    });
    expect(await seededCounts(db)).toEqual(before);

    await expect(installAddons(db, [baseManifest, addonV1])).resolves.toBeUndefined();
    expect(await db.schema.hasColumn('project_projects', 'upgrade_note')).toBe(false);
  });
});

async function seededCounts(db: Knex) {
  const rows: Record<string, number> = {};
  for (const model of [...baseManifest.models, ...projectManifest.models]) {
    rows[model.tableName] = Number(
      (await db(model.tableName).count({ count: '*' }).first())?.count ?? 0
    );
  }
  return {
    rows,
    identities: Number((await db('_orm_data').count({ count: '*' }).first())?.count ?? 0),
  };
}
