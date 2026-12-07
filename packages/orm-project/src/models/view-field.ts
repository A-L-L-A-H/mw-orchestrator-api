import { defineModel, fields } from '@moonwitness/orm';
import { User } from '@moonwitness/orm-base';
import { Project } from './project.js';

/**
 * Project Board View (GitHub Project v2 Views)
 */
export const ProjectView = defineModel('project.view', {
  table: 'project_views',
  order: 'position asc',
  fields: {
    project: fields.belongsTo(Project, { required: true, label: 'Project' }),
    github_id: fields.string({ unique: true, label: 'GitHub View ID' }),
    name: fields.string({ required: true, label: 'View Name' }),
    description: fields.string({ label: 'Description' }),
    type: fields.enum(['board', 'table', 'roadmap', 'timeline', 'custom'], {
      required: true,
      default: 'board',
      label: 'View Type',
    }),
    layout: fields.text({ hidden: true, label: 'Layout Config JSON' }),
    filters: fields.text({ hidden: true, label: 'Filters JSON' }),
    group_by: fields.string({ label: 'Group By Field' }),
    group_order: fields.text({ hidden: true, label: 'Group Order JSON' }),
    sort_by: fields.string({ label: 'Sort By Field' }),
    sort_direction: fields.enum(['asc', 'desc'], { default: 'asc', label: 'Sort Direction' }),
    visible_fields: fields.text({ hidden: true, label: 'Visible Fields JSON' }),
    row_height: fields.enum(['compact', 'comfortable', 'spacious'], { default: 'comfortable' }),
    is_public: fields.boolean({ default: false, label: 'Public View' }),
    created_by: fields.belongsTo(User, { label: 'Created By' }),
    position: fields.integer({ default: 0, label: 'Position' }),
  },
});

/**
 * Project Field (GitHub Project v2 Custom Fields)
 */
export const ProjectField = defineModel('project.field', {
  table: 'project_fields',
  order: 'position asc',
  fields: {
    project: fields.belongsTo(Project, { required: true, label: 'Project' }),
    github_id: fields.string({ unique: true, label: 'GitHub Field ID' }),
    name: fields.string({ required: true, label: 'Field Name' }),
    description: fields.string({ label: 'Description' }),
    data_type: fields.enum(
      [
        'text',
        'number',
        'date',
        'single_select',
        'iteration',
        'assignees',
        'labels',
        'milestone',
        'repository',
        'pull_requests',
      ],
      { required: true, label: 'Data Type' }
    ),
    options: fields.text({ hidden: true, label: 'Options JSON' }),
    iteration_config: fields.text({ hidden: true, label: 'Iteration Config JSON' }),
    is_required: fields.boolean({ default: false, label: 'Required' }),
    is_hidden: fields.boolean({ default: false, label: 'Hidden by Default' }),
    position: fields.integer({ default: 0, label: 'Position' }),
    last_synced_at: fields.string({ label: 'Last Synced At' }),
    sync_status: fields.enum(['synced', 'pending', 'error', 'never'], { default: 'never' }),
  },
});
