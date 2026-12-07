import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import {
  Environment,
  installAddons,
  registerView,
  Registry,
  resolveViews,
  type BaseModel,
} from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import {
  DiscussionCategory,
  Iteration,
  Label,
  manifest as projectManifest,
  Milestone,
  Project,
  ProjectAgentSession,
  ProjectComment,
  ProjectDiscussion,
  ProjectEscalation,
  ProjectField,
  ProjectStatus,
  ProjectTask,
  ProjectTaskAssignee,
  ProjectTaskDependency,
  ProjectTaskLabel,
  ProjectTaskSubscriber,
  ProjectView,
  PullRequest,
  PullRequestAssignee,
  PullRequestLabel,
  PullRequestReviewer,
  Repository,
  SyncLog,
  WebhookEvent,
} from '../src/index.js';

const models = [
  ProjectTask,
  Project,
  Repository,
  Milestone,
  Iteration,
  ProjectStatus,
  Label,
  ProjectTaskLabel,
  ProjectTaskAssignee,
  ProjectTaskSubscriber,
  ProjectTaskDependency,
  PullRequest,
  PullRequestAssignee,
  PullRequestReviewer,
  PullRequestLabel,
  ProjectComment,
  ProjectDiscussion,
  DiscussionCategory,
  ProjectView,
  ProjectField,
  WebhookEvent,
  SyncLog,
  ProjectAgentSession,
  ProjectEscalation,
] as const;

const hasOwn = (object: object, key: string): boolean => Object.hasOwn(object, key);

function relationTarget(model: (typeof models)[number], fieldName: string) {
  const field = model.fields[fieldName];
  expect(field, `${model.modelName}.${fieldName}`).toBeDefined();
  const target = field?.target;
  return typeof target === 'function' && !('tableName' in target)
    ? (target as () => { modelName: string })()
    : (target as { modelName: string } | undefined);
}

function column(model: (typeof models)[number], fieldName: string): string {
  const field = model.fields[fieldName];
  expect(field, `${model.modelName}.${fieldName}`).toBeDefined();
  return field?.kind === 'belongsTo' ? `${fieldName}_id` : fieldName;
}

function uniqueIndex(db: Knex, model: (typeof models)[number], fields: readonly string[]) {
  const columns = fields.map((field) => column(model, field));
  const hash = createHash('sha256')
    .update(`${model.tableName}.unique.${columns.join('.')}`)
    .digest('hex')
    .slice(0, 12);
  return db.raw('PRAGMA index_info(??)', [`mw_uq_${hash}`]);
}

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

describe('project models', () => {
  let db: Knex;
  let env: Environment;

  beforeEach(async () => {
    db = createDatabase();
    Registry.clear();
    await installAddons(db, [baseManifest, projectManifest]);

    for (const model of [...baseManifest.models, ...models]) Registry.register(model);
    for (const view of projectManifest.views ?? []) registerView(view);

    env = new Environment();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('declares exactly 24 unique models with matching tables, schemas, and relations', () => {
    expect(models).toHaveLength(24);
    expect(new Set(models.map((model) => model.modelName)).size).toBe(24);
    expect(new Set(models.map((model) => model.tableName)).size).toBe(24);

    for (const model of models) {
      expect(projectManifest.models).toContain(model);
      expect(model.modelName.startsWith('project.')).toBe(true);
      expect(model.tableName.startsWith('project_')).toBe(true);
      expect(model.jsonSchema.type).toBe('object');
      expect(model.jsonSchema.additionalProperties).toBe(false);
      expect(Object.keys(model.jsonSchema.properties ?? {})).toContain('id');
      expect(model.defaultOrder).toBeTruthy();

      for (const [fieldName, field] of Object.entries(model.fields)) {
        if (field.kind === 'hasMany') {
          expect(relationTarget(model, fieldName)?.modelName).toBeTruthy();
          expect(field.foreignKey).toBeTruthy();
          continue;
        }
        const stored = column(model, fieldName);
        expect(hasOwn(model.jsonSchema.properties ?? {}, stored)).toBe(true);
        if (field.kind === 'enum') {
          expect(model.jsonSchema.properties?.[stored]).toMatchObject({
            enum: expect.arrayContaining([...(field.values ?? [])]),
          });
        }
        if (field.kind === 'belongsTo') {
          const relations = model.relationMappings as Record<string, { join?: { from?: string } }>;
          const relation = relations[fieldName];
          expect(relation).toMatchObject({
            join: { from: `${model.tableName}.${stored}` },
          });
          expect(relationTarget(model, fieldName)?.modelName).toBeTruthy();
        }
      }
    }

    expect(relationTarget(ProjectTask, 'project')?.modelName).toBe(Project.modelName);
    expect(relationTarget(ProjectTask, 'assignees')?.modelName).toBe(ProjectTaskAssignee.modelName);
    expect(relationTarget(ProjectTask, 'pull_requests')?.modelName).toBe(PullRequest.modelName);
    expect(relationTarget(PullRequest, 'linked_task')?.modelName).toBe(ProjectTask.modelName);
    expect(relationTarget(ProjectDiscussion, 'answers')?.modelName).toBe(ProjectComment.modelName);
    expect(relationTarget(ProjectComment, 'replies')?.modelName).toBe(ProjectComment.modelName);
  });

  it('uses isolated scoped registries and views for every resolved model', async () => {
    expect([...Registry.getNames()].sort()).toEqual(
      [
        ...baseManifest.models.map((model) => model.modelName),
        ...models.map((model) => model.modelName),
      ].sort()
    );

    for (const model of models) {
      const bound = env.get(model.modelName);
      expect(bound.modelName).toBe(model.modelName);
      expect(bound.tableName).toBe(model.tableName);

      const resolved = resolveViews(model);
      expect(resolved.model).toBe(model.modelName);
      for (const field of resolved.fields) {
        if (model.fields[field.name]?.kind === 'hasMany') continue;
        const stored =
          model.fields[field.name]?.kind === 'belongsTo' ? `${field.name}_id` : field.name;
        expect(
          hasOwn(model.jsonSchema.properties ?? {}, stored),
          `${model.modelName}.${stored}`
        ).toBe(true);
      }
      expect(resolved.list.columns.length).toBeGreaterThan(0);
      expect(resolved.form.sections.length).toBeGreaterThan(0);
    }
  });

  it('creates every declared unique constraint in the database', async () => {
    for (const model of models) {
      for (const fields of model.uniqueConstraints) {
        const rows = await uniqueIndex(db, model, fields);
        expect(rows.length, `${model.modelName}(${fields.join(', ')})`).toBe(fields.length);
        expect(rows.map((row: { name: string }) => row.name)).toEqual(
          fields.map((field) => column(model, field))
        );
      }
    }
  });

  it('enforces unique constraints and supports create, read, update, and archive on every model', async () => {
    const userId = await userIdOf(db, 'base.user_superadmin');
    const systemUserId = await userIdOf(db, 'base.user_system');
    const projectId = await recordIdOf(db, 'project.project_moonwitness');
    const repositoryId = await recordIdOf(db, 'project.repository_moonwitness');
    const labelId = await recordIdOf(db, 'project.label_bug');
    const taskId = await recordIdOf(db, 'project.task_setup_orm');
    const prId = await recordIdOf(db, 'project.pr_setup_orm');
    const categoryId = await recordIdOf(db, 'project.discussion_category_general');

    const createValues: Record<string, Record<string, unknown>> = {
      [Project.modelName]: { name: 'CRUD Project', type: 'project_v2' },
      [Repository.modelName]: {
        github_id: 'R_CRUD',
        name: 'crud-repo',
        full_name: 'moonwitness/crud-repo',
        owner: 'moonwitness',
        url: 'https://example.invalid/crud-repo',
      },
      [Milestone.modelName]: {
        project_id: projectId,
        repository_id: repositoryId,
        title: 'CRUD Milestone',
        github_number: 900,
      },
      [Iteration.modelName]: {
        project_id: projectId,
        title: 'CRUD Iteration',
        start_date: '2026-02-01T00:00:00Z',
        end_date: '2026-02-14T00:00:00Z',
      },
      [ProjectStatus.modelName]: { project_id: projectId, name: 'CRUD Status' },
      [Label.modelName]: { name: 'crud-label', color: '#123456' },
      [ProjectTask.modelName]: {
        project_id: projectId,
        author_id: userId,
        number: 900,
        title: 'CRUD Task',
      },
      [ProjectTaskLabel.modelName]: {
        task_id: await recordIdOf(db, 'project.task_write_tests'),
        label_id: labelId,
        added_at: '2026-02-01T10:00:00Z',
      },
      [ProjectTaskAssignee.modelName]: {
        task_id: await recordIdOf(db, 'project.task_write_tests'),
        user_id: userId,
        assigned_at: '2026-02-01T10:00:00Z',
      },
      [ProjectTaskSubscriber.modelName]: {
        task_id: await recordIdOf(db, 'project.task_write_tests'),
        user_id: systemUserId,
        subscribed_at: '2026-02-01T10:00:00Z',
      },
      [ProjectTaskDependency.modelName]: {
        task_id: await recordIdOf(db, 'project.task_write_tests'),
        depends_on_task_id: taskId,
        kind: 'hard',
      },
      [PullRequest.modelName]: {
        project_id: projectId,
        repository_id: repositoryId,
        github_id: 'PR_CRUD',
        github_number: 900,
        github_url: 'https://example.invalid/pull/900',
        title: 'CRUD PR',
        head_ref: 'crud',
        base_ref: 'main',
        base_repo: 'moonwitness/crud-repo',
        created_at: '2026-02-01T10:00:00Z',
        updated_at: '2026-02-01T10:00:00Z',
      },
      [PullRequestAssignee.modelName]: {
        pull_request_id: prId,
        user_id: systemUserId,
        assigned_at: '2026-02-01T10:00:00Z',
      },
      [PullRequestReviewer.modelName]: { pull_request_id: prId, user_id: userId },
      [PullRequestLabel.modelName]: {
        pull_request_id: prId,
        label_id: await recordIdOf(db, 'project.label_documentation'),
      },
      [ProjectComment.modelName]: {
        task_id: taskId,
        author_id: userId,
        body: 'CRUD comment',
        created_at: '2026-02-01T10:00:00Z',
        updated_at: '2026-02-01T10:00:00Z',
      },
      [ProjectDiscussion.modelName]: {
        project_id: projectId,
        repository_id: repositoryId,
        category_id: categoryId,
        author_id: userId,
        github_id: 'DI_CRUD',
        github_number: 900,
        github_url: 'https://example.invalid/discussions/900',
        title: 'CRUD Discussion',
        created_at: '2026-02-01T10:00:00Z',
        updated_at: '2026-02-01T10:00:00Z',
      },
      [DiscussionCategory.modelName]: { name: 'CRUD Category', github_id: 'DIC_CRUD' },
      [ProjectView.modelName]: { project_id: projectId, name: 'CRUD View', type: 'board' },
      [ProjectField.modelName]: {
        project_id: projectId,
        name: 'CRUD Field',
        data_type: 'text',
      },
      [WebhookEvent.modelName]: {
        github_delivery_id: 'delivery_crud',
        github_event: 'issues',
        payload: '{}',
        received_at: '2026-02-01T10:00:00Z',
      },
      [SyncLog.modelName]: { type: 'manual', started_at: '2026-02-01T10:00:00Z' },
      [ProjectAgentSession.modelName]: {
        project_id: projectId,
        task_id: taskId,
        session_key: 'sess_crud_01',
        agent_name: 'crud-agent',
        status: 'running',
      },
      [ProjectEscalation.modelName]: {
        project_id: projectId,
        task_id: taskId,
        severity: 'warn',
        reason: 'CRUD escalation test',
        state: 'open',
      },
    };

    for (const model of models) {
      const Bound = env.get(model.modelName);
      const values = createValues[model.modelName];
      expect(values, `no CRUD fixture for ${model.modelName}`).toBeDefined();

      const created = (await Bound.create(values)) as BaseModel & {
        id: number;
        active?: boolean;
        [key: string]: unknown;
      };
      expect(created.id).toBeGreaterThan(0);
      expect(created.active).toBe(true);

      const read = (await Bound.browse(created.id)) as (BaseModel & { id: number }) | null;
      expect(read?.id).toBe(created.id);

      const appendOnly =
        model.modelName === WebhookEvent.modelName || model.modelName === SyncLog.modelName;
      if (appendOnly) {
        await expect(created.update({ active: false })).rejects.toThrow(/append-only/);
        await expect(Bound.unlink(created.id, true)).rejects.toThrow(/append-only/);
      } else {
        const updated = (await created.update({ active: false })) as unknown as BaseModel & {
          active?: boolean;
        };
        expect(updated.active).toBe(false);
        expect(
          ((await Bound.browse(created.id)) as (BaseModel & { active?: boolean }) | null)?.active
        ).toBe(false);

        const archived = await Bound.unlink(created.id, true);
        expect(archived).toBe(1);
        expect(await Bound.browse(created.id)).toBeNull();
      }

      for (const constraint of model.uniqueConstraints) {
        const duplicate = Object.fromEntries(
          constraint.map((field) => {
            const key = column(model, field);
            const original = created[key as keyof typeof created];
            return [
              key,
              typeof original === 'number' ? original + 100000 : `${original}-duplicate`,
            ];
          })
        );
        if (Object.values(duplicate).some((value) => value === undefined)) continue;
        await expect(Bound.create(duplicate)).rejects.toThrow();
      }
    }
  });

  it('eager-loads representative relations through the scoped environment', async () => {
    const taskId = await recordIdOf(db, 'project.task_setup_orm');
    const labelId = await recordIdOf(db, 'project.label_bug');
    const Task = env.get('project.task');
    const tasks = (await Task.search([['id', '=', taskId]], {
      withGraphFetched: 'labels',
    })) as unknown as Array<{ id: number; labels: Array<{ label_id: number }> }>;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.labels?.length).toBeGreaterThan(0);
    expect(tasks[0]?.labels?.[0]?.label_id).toBe(labelId);

    const Discussion = env.get('project.discussion');
    const discussions = await Discussion.query().findById(
      await recordIdOf(db, 'project.discussion_welcome')
    );
    expect(discussions).toBeDefined();
  });

  it('rejects writes that violate required, enum, pattern, and foreign-key rules', async () => {
    const Task = env.get('project.task');
    await expect(Task.create({ project_id: 1, author_id: 1, number: 1 })).rejects.toThrow();
    await expect(
      Task.create({
        project_id: 1,
        author_id: 1,
        number: 9001,
        title: 'Invalid state',
        state: 'not-a-state',
      })
    ).rejects.toThrow();

    const Status = env.get('project.status');
    await expect(
      Status.create({ project_id: 1, name: 'Invalid color', color: 'not-a-color' })
    ).rejects.toThrow();

    const Label = env.get('project.label');
    await expect(
      Label.create({ name: 'orphan', color: '#123456', project_id: 987654 })
    ).rejects.toThrow();
  });
});

async function userIdOf(db: Knex, id: string): Promise<number> {
  const row = await db('_orm_data').where({ id }).first('record_id');
  if (!row) throw new Error(`missing seed ${id}`);
  return row.record_id as number;
}

async function recordIdOf(db: Knex, id: string): Promise<number> {
  return userIdOf(db, id);
}
