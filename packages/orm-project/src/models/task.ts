import { defineModel, fields, type BaseModel } from '@moonwitness/orm';
import { Company, User } from '@moonwitness/orm-base';
import { Project, ProjectStatus, Label } from './project.js';
import { Repository } from './repository.js';
import { Milestone, Iteration } from './milestone-iteration.js';
import { PullRequest } from './pull-request.js';
import { ProjectTaskDependency } from './task-dependency.js';

// Forward reference helpers to break circular TypeScript inference cleanly
const CompanyRef = (): typeof BaseModel => Company;
const ProjectRef = (): typeof BaseModel => Project;
const RepositoryRef = (): typeof BaseModel => Repository;
const MilestoneRef = (): typeof BaseModel => Milestone;
const IterationRef = (): typeof BaseModel => Iteration;
const ProjectStatusRef = (): typeof BaseModel => ProjectStatus;
const ProjectTaskRef = (): typeof BaseModel => ProjectTask;
const ProjectTaskAssigneeRef = (): typeof BaseModel => ProjectTaskAssignee;
const ProjectTaskLabelRef = (): typeof BaseModel => ProjectTaskLabel;
const ProjectTaskSubscriberRef = (): typeof BaseModel => ProjectTaskSubscriber;
const ProjectTaskDependencyRef = (): typeof BaseModel => ProjectTaskDependency;
const PullRequestRef = (): typeof BaseModel => PullRequest;

/**
 * Project Task / Issue Model (Aligned with GitHub Issues, Projects v2 & WorkGraph v2)
 */
export const ProjectTask = defineModel('project.task', {
  table: 'project_tasks',
  order: 'position asc, id desc',
  unique: [
    ['project', 'number'],
    ['project', 'code'],
  ],
  fields: {
    // Core Identity (GitHub Issue + WorkGraph v2 compatible)
    number: fields.integer({
      required: true,
      label: 'Issue Number',
      help: 'Sequential number within the project/repository (like GitHub #123)',
    }),
    code: fields.string({ label: 'WorkGraph Code' }),
    display_code: fields.string({ label: 'Display Code' }),
    external_ref: fields.string({ unique: true, label: 'External Ref / URN' }),
    title: fields.string({
      required: true,
      label: 'Title',
      help: 'Short descriptive title',
    }),
    body: fields.text({
      label: 'Description',
      help: 'Full description with GitHub-flavored markdown support',
    }),
    body_html: fields.text({
      hidden: true,
      label: 'Rendered HTML',
    }),

    // Type & State
    type: fields.enum(
      [
        'issue',
        'pull_request',
        'task',
        'epic',
        'milestone',
        'iteration',
        'bug',
        'feature',
        'documentation',
        'maintenance',
        'spike',
      ],
      { required: true, default: 'task', label: 'Type' }
    ),
    state: fields.enum(
      [
        'open',
        'closed',
        'draft',
        'pending',
        'blocked',
        'in_progress',
        'in_review',
        'ready',
        'archived',
      ],
      {
        required: true,
        default: 'open',
        label: 'State',
        help: 'Local workflow state (open/closed/draft/pending/blocked/in_progress/in_review/ready/archived) - distinct from GitHub state and board status',
      }
    ),
    state_reason: fields.enum(['completed', 'not_planned', 'duplicate', 'reopened'], {
      label: 'Close Reason',
    }),
    work_status: fields.enum(
      ['backlog', 'todo', 'in_progress', 'review', 'blocked', 'done', 'skipped', 'cancelled'],
      { default: 'todo', label: 'WorkGraph Status' }
    ),
    delivery_stage: fields.enum(['local', 'verified_dev', 'in_main', 'released', 'na'], {
      default: 'local',
      label: 'Delivery Stage',
    }),
    model_tier: fields.enum(['fast', 'standard', 'deep', 'human', 'flash', 'neon', 'argon'], {
      label: 'Model Tier',
    }),
    risk_tier: fields.enum(['R0', 'R1', 'R2', 'R3', 'R4'], { label: 'Risk Tier' }),
    attempts: fields.integer({ default: 0, label: 'Attempts' }),

    // Project & Repository Context
    company: fields.belongsTo(CompanyRef, { label: 'Company' }),
    project: fields.belongsTo(ProjectRef, { required: true, label: 'Project' }),
    repository: fields.belongsTo(RepositoryRef, { label: 'Repository' }),

    // Ownership & Assignment
    author: fields.belongsTo(User, { required: true, label: 'Author' }),
    assignees: fields.hasMany(ProjectTaskAssigneeRef, {
      foreignKey: 'task_id',
      label: 'Assignees',
    }),
    labels: fields.hasMany(ProjectTaskLabelRef, { foreignKey: 'task_id', label: 'Labels' }),
    subscribers: fields.hasMany(ProjectTaskSubscriberRef, {
      foreignKey: 'task_id',
      label: 'Subscribers',
    }),

    // Milestone & Iteration
    milestone: fields.belongsTo(MilestoneRef, { label: 'Milestone' }),
    iteration: fields.belongsTo(IterationRef, { label: 'Iteration/Sprint' }),

    // GitHub Project v2 Custom Fields
    status: fields.belongsTo(ProjectStatusRef, {
      label: 'Board Status',
      help: 'Project board column status (e.g., Todo, In Progress, Done) - distinct from local workflow state and GitHub state',
    }),
    priority: fields.enum(['critical', 'high', 'medium', 'low', 'none'], {
      default: 'none',
      label: 'Priority',
    }),
    size: fields.enum(['xs', 's', 'm', 'l', 'xl', 'xxl', 'none'], {
      default: 'none',
      label: 'Size Estimate',
    }),
    story_points: fields.integer({ label: 'Story Points' }),

    // Timeline
    started_at: fields.string({ label: 'Started At' }),
    closed_at: fields.string({ label: 'Closed At' }),
    due_date: fields.string({ label: 'Due Date' }),
    target_date: fields.string({ label: 'Target Date' }),

    // GitHub Integration
    github_id: fields.string({ unique: true, label: 'GitHub Node ID' }),
    github_number: fields.integer({ label: 'GitHub Number' }),
    github_url: fields.string({ label: 'GitHub URL' }),
    github_repository: fields.string({ label: 'GitHub Repository (owner/repo)' }),
    github_state: fields.enum(['open', 'closed', 'draft'], {
      label: 'GitHub State',
      help: 'GitHub Issue/PR state (open/closed/draft) - distinct from local workflow state',
    }),
    github_locked: fields.boolean({ default: false, label: 'GitHub Locked' }),
    github_locked_reason: fields.enum(['off_topic', 'too_heated', 'resolved', 'spam'], {
      label: 'GitHub Lock Reason',
    }),
    github_author_association: fields.enum(
      [
        'collaborator',
        'contributor',
        'first_time_contributor',
        'first_timer',
        'mannequin',
        'member',
        'none',
        'owner',
      ],
      { label: 'GitHub Author Association' }
    ),

    // Reactions
    reactions: fields.text({ hidden: true, label: 'Reactions JSON' }),
    reaction_counts: fields.text({ hidden: true, label: 'Reaction Counts Cache' }),

    // Hierarchy & PR link
    parent_task: fields.belongsTo(ProjectTaskRef, { label: 'Parent Task' }),
    sub_tasks: fields.hasMany(ProjectTaskRef, { foreignKey: 'parent_task_id', label: 'Sub-tasks' }),
    dependencies: fields.hasMany(ProjectTaskDependencyRef, {
      foreignKey: 'task_id',
      label: 'Dependencies',
    }),
    pull_requests: fields.hasMany(PullRequestRef, {
      foreignKey: 'linked_task_id',
      label: 'Pull Requests',
    }),

    // Project v2 Item metadata
    project_item_id: fields.string({ unique: true, label: 'Project Item ID' }),
    project_number: fields.integer({ label: 'Project Number' }),
    position: fields.integer({ default: 0, label: 'Position' }),
    custom_fields: fields.text({ hidden: true, label: 'Custom Fields JSON' }),

    // Time Tracking
    estimated_hours: fields.integer({ label: 'Estimated Hours' }),
    logged_hours: fields.integer({ default: 0, label: 'Logged Hours' }),
    remaining_hours: fields.integer({ label: 'Remaining Hours' }),

    // Flags
    is_pinned: fields.boolean({ default: false, label: 'Pinned' }),
    is_archived: fields.boolean({ default: false, label: 'Archived' }),
    locked: fields.boolean({ default: false, label: 'Locked' }),
    lock_reason: fields.string({ label: 'Lock Reason' }),

    // Sync & WorkContract metadata
    scope_json: fields.text({ hidden: true, label: 'WorkGraph Scope JSON' }),
    acceptance_criteria_json: fields.text({ hidden: true, label: 'Acceptance Criteria JSON' }),
    evidence_ref: fields.string({ label: 'Evidence Ref' }),
    proof_sha256: fields.string({ label: 'Proof SHA-256' }),
    commit_sha: fields.string({ label: 'Commit SHA' }),
    authority_hashes_json: fields.text({ hidden: true, label: 'Authority Hashes JSON' }),
    last_synced_at: fields.string({ label: 'Last Synced At' }),
    sync_status: fields.enum(['synced', 'pending', 'conflict', 'error', 'never'], {
      default: 'never',
      label: 'Sync Status',
    }),
    sync_error: fields.text({ hidden: true, label: 'Sync Error' }),
    rev: fields.string({ label: 'Revision Hash' }),
    sync_origin: fields.enum(['git', 'brain', 'board'], { label: 'Sync Origin' }),
    deleted_at: fields.string({ label: 'Deleted At' }),
  },
});

/**
 * Project Task - Label junction
 */
export const ProjectTaskLabel = defineModel('project.task_label', {
  table: 'project_task_labels',
  unique: [['task', 'label']],
  fields: {
    task: fields.belongsTo(ProjectTaskRef, { required: true, label: 'Task' }),
    label: fields.belongsTo(Label, { required: true, label: 'Label' }),
    added_by: fields.belongsTo(User, { label: 'Added By' }),
    added_at: fields.string({ required: true, label: 'Added At' }),
  },
});

/**
 * Project Task Assignee
 */
export const ProjectTaskAssignee = defineModel('project.task_assignee', {
  table: 'project_task_assignees',
  unique: [['task', 'user']],
  fields: {
    task: fields.belongsTo(ProjectTaskRef, { required: true, label: 'Task' }),
    user: fields.belongsTo(User, { required: true, label: 'Assignee' }),
    assigned_by: fields.belongsTo(User, { label: 'Assigned By' }),
    assigned_at: fields.string({ required: true, label: 'Assigned At' }),
    role: fields.enum(['assignee', 'reviewer', 'owner', 'watcher'], {
      default: 'assignee',
      label: 'Role',
    }),
  },
});

/**
 * Project Task Subscriber
 */
export const ProjectTaskSubscriber = defineModel('project.task_subscriber', {
  table: 'project_task_subscribers',
  unique: [['task', 'user']],
  fields: {
    task: fields.belongsTo(ProjectTaskRef, { required: true, label: 'Task' }),
    user: fields.belongsTo(User, { required: true, label: 'Subscriber' }),
    subscribed_at: fields.string({ required: true, label: 'Subscribed At' }),
    reason: fields.enum(
      ['author', 'assignee', 'reviewer', 'mentioned', 'subscribed', 'commented'],
      {
        default: 'subscribed',
        label: 'Subscription Reason',
      }
    ),
  },
});
