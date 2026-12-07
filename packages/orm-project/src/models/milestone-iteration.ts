import { defineModel, fields } from '@moonwitness/orm';
import { Project } from './project.js';
import { Repository } from './repository.js';

/**
 * Milestone (GitHub Milestone)
 */
export const Milestone = defineModel('project.milestone', {
  table: 'project_milestones',
  order: 'due_on asc, title asc',
  unique: [
    ['project', 'github_number'],
    ['repository', 'github_number'],
    ['project', 'code'],
  ],
  fields: {
    project: fields.belongsTo(Project, { required: true, label: 'Project' }),
    repository: fields.belongsTo(Repository, { label: 'Repository' }),

    code: fields.string({ label: 'Milestone / Wave Code' }),
    external_ref: fields.string({ unique: true, label: 'External Ref / URN' }),
    spec_file: fields.string({ label: 'Spec File' }),
    depends_on_json: fields.text({ hidden: true, label: 'Depends On JSON' }),
    sort_order: fields.integer({ default: 0, label: 'Sort Order' }),

    github_id: fields.string({ unique: true, label: 'GitHub Milestone ID' }),
    github_number: fields.integer({ label: 'GitHub Milestone Number' }),
    github_url: fields.string({ label: 'GitHub URL' }),

    title: fields.string({ required: true, label: 'Title' }),
    description: fields.text({ label: 'Description' }),
    description_html: fields.text({ hidden: true, label: 'Description HTML' }),

    state: fields.enum(['open', 'closed'], { default: 'open', label: 'State' }),

    due_on: fields.string({ label: 'Due Date (ISO 8601)' }),
    closed_at: fields.string({ label: 'Closed At' }),
    created_at: fields.string({ label: 'Created At' }),
    updated_at: fields.string({ label: 'Updated At' }),

    open_issues: fields.integer({ default: 0, label: 'Open Issues' }),
    closed_issues: fields.integer({ default: 0, label: 'Closed Issues' }),

    last_synced_at: fields.string({ label: 'Last Synced At' }),
    sync_status: fields.enum(['synced', 'pending', 'error', 'never'], { default: 'never' }),
    rev: fields.string({ label: 'Revision Hash' }),
    sync_origin: fields.enum(['git', 'brain', 'board'], { label: 'Sync Origin' }),
    deleted_at: fields.string({ label: 'Deleted At' }),
  },
});

/**
 * Iteration / Sprint (GitHub Project v2 Iteration)
 */
export const Iteration = defineModel('project.iteration', {
  table: 'project_iterations',
  order: 'start_date desc',
  fields: {
    project: fields.belongsTo(Project, { required: true, label: 'Project' }),

    github_id: fields.string({ unique: true, label: 'GitHub Iteration ID' }),
    github_number: fields.integer({ label: 'GitHub Iteration Number' }),

    title: fields.string({ required: true, label: 'Title (e.g., "Sprint 23")' }),
    description: fields.text({ label: 'Description' }),

    start_date: fields.string({ required: true, label: 'Start Date (ISO 8601)' }),
    end_date: fields.string({ required: true, label: 'End Date (ISO 8601)' }),

    state: fields.enum(['planned', 'active', 'completed', 'cancelled'], {
      default: 'planned',
      label: 'State',
    }),

    goal: fields.text({ label: 'Sprint Goal' }),
    goal_html: fields.text({ hidden: true, label: 'Goal HTML' }),

    committed_points: fields.integer({ default: 0, label: 'Committed Story Points' }),
    completed_points: fields.integer({ default: 0, label: 'Completed Story Points' }),

    last_synced_at: fields.string({ label: 'Last Synced At' }),
    sync_status: fields.enum(['synced', 'pending', 'error', 'never'], { default: 'never' }),
    rev: fields.string({ label: 'Revision Hash' }),
    sync_origin: fields.enum(['git', 'brain', 'board'], { label: 'Sync Origin' }),
    deleted_at: fields.string({ label: 'Deleted At' }),
  },
});
