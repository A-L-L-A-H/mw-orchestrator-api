import { defineModel, fields, type BaseModel } from '@moonwitness/orm';
import { User } from '@moonwitness/orm-base';
import { Project, Label } from './project.js';
import { Repository } from './repository.js';
import { Milestone } from './milestone-iteration.js';
import { ProjectTask } from './task.js';

// Forward reference helpers to break circular TypeScript inference cleanly
const PullRequestRef = (): typeof BaseModel => PullRequest;
const PullRequestAssigneeRef = (): typeof BaseModel => PullRequestAssignee;
const PullRequestReviewerRef = (): typeof BaseModel => PullRequestReviewer;
const PullRequestLabelRef = (): typeof BaseModel => PullRequestLabel;
const ProjectTaskRef = (): typeof BaseModel => ProjectTask;

/**
 * Pull Request (linked to Project Task)
 */
export const PullRequest = defineModel('project.pull_request', {
  table: 'project_pull_requests',
  order: 'created_at desc',
  unique: [['repository', 'github_number']],
  fields: {
    project: fields.belongsTo(Project, { required: true, label: 'Project' }),
    repository: fields.belongsTo(Repository, { required: true, label: 'Repository' }),

    github_id: fields.string({ required: true, unique: true, label: 'GitHub PR ID' }),
    github_number: fields.integer({ required: true, label: 'GitHub PR Number' }),
    github_url: fields.string({ required: true, label: 'GitHub PR URL' }),

    title: fields.string({ required: true, label: 'Title' }),
    body: fields.text({ label: 'Description' }),
    body_html: fields.text({ hidden: true, label: 'Description HTML' }),

    state: fields.enum(['open', 'closed', 'merged', 'draft'], { default: 'open', label: 'State' }),

    // Branches
    head_ref: fields.string({ required: true, label: 'Head Branch' }),
    head_sha: fields.string({ label: 'Head Commit SHA' }),
    head_repo: fields.string({ label: 'Head Repository (owner/repo)' }),
    base_ref: fields.string({ required: true, label: 'Base Branch' }),
    base_sha: fields.string({ label: 'Base Commit SHA' }),
    base_repo: fields.string({ required: true, label: 'Base Repository (owner/repo)' }),

    // Merge info
    mergeable: fields.enum(['mergeable', 'conflicting', 'unknown'], {
      default: 'unknown',
      label: 'Mergeable State',
    }),
    merged: fields.boolean({ default: false, label: 'Merged' }),
    merged_at: fields.string({ label: 'Merged At' }),
    merged_by: fields.belongsTo(User, { label: 'Merged By' }),
    merge_commit_sha: fields.string({ label: 'Merge Commit SHA' }),

    // Review & Checks
    review_decision: fields.enum(['approved', 'changes_requested', 'review_required', 'pending'], {
      label: 'Review Decision',
    }),
    checks_status: fields.enum(
      [
        'pending',
        'success',
        'failure',
        'neutral',
        'cancelled',
        'skipped',
        'timed_out',
        'action_required',
      ],
      { default: 'pending', label: 'Checks Status' }
    ),

    // Stats
    additions: fields.integer({ default: 0, label: 'Additions' }),
    deletions: fields.integer({ default: 0, label: 'Deletions' }),
    changed_files: fields.integer({ default: 0, label: 'Changed Files' }),
    commits_count: fields.integer({ default: 0, label: 'Commits' }),
    comments_count: fields.integer({ default: 0, label: 'Comments' }),
    review_comments_count: fields.integer({ default: 0, label: 'Review Comments' }),

    // Dates
    created_at: fields.string({ required: true, label: 'Created At' }),
    updated_at: fields.string({ required: true, label: 'Updated At' }),
    closed_at: fields.string({ label: 'Closed At' }),

    // Author
    author: fields.belongsTo(User, { label: 'Author' }),
    author_association: fields.enum(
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
      { label: 'Author Association' }
    ),

    // Relations
    assignees: fields.hasMany(PullRequestAssigneeRef, {
      foreignKey: 'pull_request_id',
      label: 'Assignees',
    }),
    reviewers: fields.hasMany(PullRequestReviewerRef, {
      foreignKey: 'pull_request_id',
      label: 'Reviewers',
    }),
    labels: fields.hasMany(PullRequestLabelRef, { foreignKey: 'pull_request_id', label: 'Labels' }),
    milestone: fields.belongsTo(Milestone, { label: 'Milestone' }),
    linked_task: fields.belongsTo(ProjectTaskRef, { label: 'Linked Task' }),

    // Sync
    last_synced_at: fields.string({ label: 'Last Synced At' }),
    sync_status: fields.enum(['synced', 'pending', 'error', 'never'], { default: 'never' }),
  },
});

/**
 * Pull Request Assignee
 */
export const PullRequestAssignee = defineModel('project.pr_assignee', {
  table: 'project_pull_request_assignees',
  unique: [['pull_request', 'user']],
  fields: {
    pull_request: fields.belongsTo(PullRequestRef, { required: true, label: 'Pull Request' }),
    user: fields.belongsTo(User, { required: true, label: 'Assignee' }),
    assigned_at: fields.string({ required: true, label: 'Assigned At' }),
  },
});

/**
 * Pull Request Reviewer
 */
export const PullRequestReviewer = defineModel('project.pr_reviewer', {
  table: 'project_pull_request_reviewers',
  fields: {
    pull_request: fields.belongsTo(PullRequestRef, { required: true, label: 'Pull Request' }),
    user: fields.belongsTo(User, { label: 'Reviewer (user)' }),
    team: fields.string({ label: 'Reviewer (team slug)' }),
    state: fields.enum(
      ['pending', 'requested', 'approved', 'changes_requested', 'commented', 'dismissed'],
      {
        default: 'pending',
        label: 'Review State',
      }
    ),
    requested_at: fields.string({ label: 'Requested At' }),
    reviewed_at: fields.string({ label: 'Reviewed At' }),
  },
});

/**
 * Pull Request Label
 */
export const PullRequestLabel = defineModel('project.pr_label', {
  table: 'project_pull_request_labels',
  unique: [['pull_request', 'label']],
  fields: {
    pull_request: fields.belongsTo(PullRequestRef, { required: true, label: 'Pull Request' }),
    label: fields.belongsTo(Label, { required: true, label: 'Label' }),
  },
});
