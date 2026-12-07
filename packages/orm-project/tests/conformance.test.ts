import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { Environment, Registry, installAddons, registerView, resolveViews } from '@moonwitness/orm';
import { manifest as baseManifest, ModelAccess } from '@moonwitness/orm-base';
import { manifest as projectManifest } from '../src/index.js';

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

function fieldNames(model: (typeof projectManifest.models)[number]): Set<string> {
  const names = new Set<string>([
    'id',
    'active',
    'create_date',
    'write_date',
    'create_uid',
    'write_uid',
  ]);
  for (const [name, field] of Object.entries(model.fields)) {
    names.add(name);
    names.add(field.kind === 'belongsTo' ? `${name}_id` : name);
  }
  return names;
}

describe('project addon conformance', () => {
  let db: Knex;
  let env: Environment;

  beforeEach(async () => {
    db = createDatabase();
    Registry.clear();
    await installAddons(db, [baseManifest, projectManifest]);

    for (const model of [...baseManifest.models, ...projectManifest.models])
      Registry.register(model);
    for (const view of projectManifest.views ?? []) registerView(view);
    env = new Environment();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('installs idempotently with matching seed and table row counts', async () => {
    const first = await snapshot(db);

    await installAddons(db, [baseManifest, projectManifest]);
    const second = await snapshot(db);

    expect(second).toEqual(first);
    expect(first.identities).toBe(
      (baseManifest.data?.length ?? 0) + (projectManifest.data?.length ?? 0)
    );
    expect(first.addon.version).toBe(projectManifest.version);
    expect(
      await db('_orm_addons').where({ name: projectManifest.name }).count({ count: '*' }).first()
    ).toMatchObject({ count: 1 });
    for (const [table, count] of Object.entries(first.rows)) {
      expect(await countRows(db, table), table).toBe(count);
    }
  });

  it('keeps addon setup triggers idempotent across reinstalls', async () => {
    const triggers = async () =>
      (
        await db.raw<{ name: string }[]>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name"
        )
      ).map((row) => row.name);

    const before = await triggers();
    await installAddons(db, [baseManifest, projectManifest]);
    expect(await triggers()).toEqual(before);
    expect(before).toContain('project_webhook_events_reject_update');
    expect(before).toContain('project_webhook_events_reject_delete');
    expect(before).toContain('project_sync_logs_reject_update');
  });

  it('defines views whose columns are valid model fields', async () => {
    const models = new Map(projectManifest.models.map((model) => [model.modelName, model]));
    expect(projectManifest.views?.length).toBe(projectManifest.models.length);

    for (const view of projectManifest.views ?? []) {
      const model = models.get(view.model);
      expect(model, `missing model for view ${view.model}`).toBeDefined();
      const names = fieldNames(model!);
      for (const column of view.spec.list?.columns ?? []) {
        expect(names.has(column), `${view.model}.list.${column}`).toBe(true);
      }
      for (const section of view.spec.form?.sections ?? []) {
        for (const field of section.fields) {
          expect(names.has(field), `${view.model}.form.${field}`).toBe(true);
        }
      }
      for (const field of view.spec.search?.fields ?? []) {
        expect(names.has(field), `${view.model}.search.${field}`).toBe(true);
      }
      for (const filter of view.spec.search?.filters ?? []) {
        for (const [field, operator, value] of filter.domain) {
          expect(field, `${view.model} filter field`).toBeTypeOf('string');
          expect(operator, `${view.model} filter operator`).toBeTypeOf('string');
          expect(value, `${view.model} filter value`).toBeDefined();
          expect(names.has(String(field)), `${view.model}.filter.${String(field)}`).toBe(true);
        }
      }

      const bound = env.get(view.model);
      const resolved = resolveViews(bound);
      expect(resolved.list.columns).toEqual(view.spec.list?.columns ?? []);
      const resolvedNames = new Set(resolved.fields.map((field: { name: string }) => field.name));
      for (const column of resolved.list.columns) {
        expect(resolvedNames.has(column), `${view.model}.resolved.list.${column}`).toBe(true);
      }
      for (const section of resolved.form.sections) {
        for (const field of section.fields) {
          expect(resolvedNames.has(field), `${view.model}.resolved.form.${field}`).toBe(true);
        }
      }
    }
  });

  it('covers every model with a menu and exposes views for every menu', () => {
    const viewModels = new Set((projectManifest.views ?? []).map((view) => view.model));
    const menuModels = projectManifest.menus?.map((menu) => menu.model) ?? [];
    const modelNames = projectManifest.models.map((model) => model.modelName);

    expect(new Set(menuModels).size).toBe(menuModels.length);
    expect([...menuModels].sort()).toEqual([...modelNames].sort());
    for (const menu of projectManifest.menus ?? []) {
      expect(modelNames).toContain(menu.model);
      expect(viewModels.has(menu.model), `no view for ${menu.model}`).toBe(true);
      expect(menu.group.trim()).not.toBe('');
      expect(menu.sequence).toBeGreaterThan(0);
    }
  });

  it('has seed references that resolve to installed rows with valid fields', async () => {
    const models = new Map<string, (typeof projectManifest.models)[number]>(
      projectManifest.models.map((model) => [model.modelName, model])
    );
    models.set(ModelAccess.modelName, ModelAccess);
    const ids = new Set(projectManifest.data?.map((record) => record.id) ?? []);
    expect(ids.size).toBe(projectManifest.data?.length ?? 0);

    for (const record of projectManifest.data ?? []) {
      expect(record.id.startsWith('project.')).toBe(true);
      const model = models.get(record.model.modelName);
      expect(model, `unowned seed model ${record.model.modelName}`).toBeDefined();
      expect(await db.schema.hasTable(model!.tableName)).toBe(true);
      const names = fieldNames(model!);

      for (const field of Object.keys(record.values)) {
        expect(names.has(field), `${record.id}.${field}`).toBe(true);
      }
      const identity = await db('_orm_data').where({ id: record.id }).first('model', 'record_id');
      expect(identity, `missing seed identity ${record.id}`).toBeDefined();
      expect(identity?.model).toBe(record.model.modelName);
      const row = await db(record.model.tableName).where({ id: identity?.record_id }).first();
      expect(row, `missing seed row ${record.id}`).toBeDefined();

      for (const [name, value] of Object.entries(record.values)) {
        if (typeof value === 'object' && value !== null && '$ref' in value) continue;
        const field = model!.fields[name];
        expect(field, `${record.id}.${name} field`).toBeDefined();
        if (field?.values) {
          expect(field.values).toContain(String(value));
        }
        expect(row?.[name]).toBeDefined();
      }
      for (const value of Object.values(record.values)) {
        if (typeof value === 'object' && value !== null && '$ref' in value) {
          const reference = await db('_orm_data').where({ id: value.$ref }).first('record_id');
          expect(reference, `${record.id} references missing ${value.$ref}`).toBeDefined();
          expect(ids.has(value.$ref) || reference).toBeTruthy();
        }
      }
    }

    for (const model of projectManifest.models) {
      const seeds = (projectManifest.data ?? []).filter(
        (record) => record.model.modelName === model.modelName
      );
      if (model.uniqueConstraints.length === 0) continue;
      for (const constraint of model.uniqueConstraints) {
        const keys = new Set(
          seeds.map((record) =>
            constraint
              .map((field) => {
                const value = record.values[field];
                return typeof value === 'object' && value !== null && '$ref' in value
                  ? value.$ref
                  : value;
              })
              .filter((value) => value !== undefined)
              .join('|')
          )
        );
        expect(keys.size, `${model.modelName} duplicate unique seed`).toBe(seeds.length);
      }
    }
  });
});

async function snapshot(db: Knex) {
  const identities = Number((await db('_orm_data').count({ count: '*' }).first())?.count ?? 0);
  const addon = await db('_orm_addons').where({ name: projectManifest.name }).first('version');
  const rows: Record<string, number> = {};
  for (const model of [...baseManifest.models, ...projectManifest.models, ModelAccess]) {
    rows[model.tableName] = await countRows(db, model.tableName);
  }
  return { identities, addon, rows };
}

async function countRows(db: Knex, table: string): Promise<number> {
  return Number((await db(table).count({ count: '*' }).first())?.count ?? 0);
}
