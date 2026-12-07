import { defineModel, fields, type BaseModel } from '@moonwitness/orm';
import { Company } from '@moonwitness/orm-base';
import { Repository } from './repository.js';

const CompanyRef = (): typeof BaseModel => Company;

/**
 * Project / Repository (GitHub Project v2 or Repository)
 */
export const Project = defineModel('project.project', {
  table: 'project_projects',
  order: 'name asc',
  fields: {
    name: fields.string({ required: true, unique: true, label: 'Name' }),
    company: fields.belongsTo(CompanyRef, { label: 'Company' }),
    code: fields.string({ unique: true, label: 'WorkGraph Code' }),
    external_ref: fields.string({ unique: true, label: 'External Ref / URN' }),
    source_kind: fields.enum(['manual', 'github', 'plan_taskos', 'roadmap'], {
      default: 'manual',
      label: 'Source Kind',
    }),
    schema_version: fields.string({ label: 'Schema Version' }),
    target_branch: fields.string({ label: 'Target Branch' }),
    adr_file: fields.string({ label: 'ADR File' }),
    execution_policy_json: fields.text({ hidden: true, label: 'Execution Policy JSON' }),
    description: fields.text({ label: 'Description' }),
    description_html: fields.text({ hidden: true, label: 'Description HTML' }),

    // GitHub Project v2
    github_id: fields.string({ unique: true, label: 'GitHub Project ID' }),
    github_number: fields.integer({ label: 'GitHub Project Number' }),
    github_url: fields.string({ label: 'GitHub Project URL' }),
    github_owner: fields.string({ label: 'GitHub Owner (user/org)' }),
    github_repository: fields.string({ label: 'GitHub Repository (if repo-level)' }),

    type: fields.enum(['project_v2', 'repository', 'organization', 'user'], {
      required: true,
      default: 'project_v2',
      label: 'Project Type',
    }),
    visibility: fields.enum(['public', 'private', 'internal'], {
      default: 'private',
      label: 'Visibility',
    }),
    settings: fields.text({
      hidden: true,
      label: 'Settings JSON',
      help: 'Project board settings, automation rules, etc.',
    }),
    template: fields.enum(
      ['basic', 'bug_triage', 'feature_request', 'roadmap', 'sprint', 'kanban', 'custom'],
      { default: 'basic', label: 'Template' }
    ),
    is_active: fields.boolean({ default: true, label: 'Active' }),
    is_archived: fields.boolean({ default: false, label: 'Archived' }),

    last_synced_at: fields.string({ label: 'Last Synced At' }),
    sync_status: fields.enum(['synced', 'pending', 'error', 'never'], { default: 'never' }),
    rev: fields.string({ label: 'Revision Hash' }),
    sync_origin: fields.enum(['git', 'brain', 'board'], { label: 'Sync Origin' }),
  },
});

/**
 * Project Status (GitHub Project v2 Status field options)
 */
export const ProjectStatus = defineModel('project.status', {
  table: 'project_statuses',
  order: 'position asc',
  unique: [
    ['project', 'github_id'],
    ['project', 'position'],
  ],
  fields: {
    project: fields.belongsTo(Project, { required: true, label: 'Project' }),
    github_id: fields.string({ unique: true, label: 'GitHub Status Option ID' }),

    name: fields.string({ required: true, label: 'Name (e.g., "Todo", "In Progress", "Done")' }),
    description: fields.string({ label: 'Description' }),
    color: fields.string({
      label: 'Color (hex)',
      pattern: '^#[0-9a-fA-F]{6}$',
      help: 'Hex color code for board column',
    }),
    position: fields.integer({ default: 0, label: 'Position' }),

    category: fields.enum(['todo', 'in_progress', 'in_review', 'done', 'blocked', 'custom'], {
      default: 'custom',
      label: 'Category',
    }),

    wip_limit: fields.integer({ label: 'WIP Limit' }),
    auto_assign: fields.boolean({ default: false, label: 'Auto-assign on move' }),
    auto_transition: fields.text({ hidden: true, label: 'Auto-transition Rules JSON' }),
  },
});

/**
 * Label (GitHub Label)
 */
export const Label = defineModel('project.label', {
  table: 'project_labels',
  order: 'name asc',
  unique: [
    ['project', 'name'],
    ['repository', 'name'],
  ],
  fields: {
    project: fields.belongsTo(Project, { label: 'Project (null = org/global)' }),
    repository: fields.belongsTo(Repository, { label: 'Repository (null = org/global)' }),

    github_id: fields.string({ unique: true, label: 'GitHub Label ID' }),
    github_url: fields.string({ label: 'GitHub URL' }),

    name: fields.string({ required: true, label: 'Name' }),
    description: fields.string({ label: 'Description' }),
    color: fields.string({
      required: true,
      label: 'Color (hex)',
      pattern: '^#[0-9a-fA-F]{6}$',
    }),
    is_default: fields.boolean({ default: false, label: 'Default Label' }),
    category: fields.enum(['type', 'priority', 'status', 'area', 'team', 'size', 'custom'], {
      default: 'custom',
      label: 'Category',
    }),
  },
});
