import { defineModel, fields, type BaseModel } from '@moonwitness/orm';
import { User } from '@moonwitness/orm-base';
import { Project } from './project.js';
import { Repository } from './repository.js';
import { ProjectTask } from './task.js';
import { PullRequest } from './pull-request.js';

// Forward reference helpers to break circular TypeScript inference cleanly
const ProjectCommentRef = (): typeof BaseModel => ProjectComment;
const ProjectDiscussionRef = (): typeof BaseModel => ProjectDiscussion;
const DiscussionCategoryRef = (): typeof BaseModel => DiscussionCategory;

/**
 * Discussion Category (GitHub Discussion Categories)
 */
export const DiscussionCategory = defineModel('project.discussion_category', {
  table: 'project_discussion_categories',
  order: 'position asc',
  fields: {
    project: fields.belongsTo(Project, { label: 'Project' }),
    repository: fields.belongsTo(Repository, { label: 'Repository' }),
    github_id: fields.string({ unique: true, label: 'GitHub Category ID' }),
    name: fields.string({ required: true, label: 'Name' }),
    description: fields.string({ label: 'Description' }),
    emoji: fields.string({ label: 'Emoji' }),
    type: fields.enum(['announcement', 'q_and_a', 'discussion', 'show_and_tell', 'poll'], {
      default: 'discussion',
      label: 'Type',
    }),
    position: fields.integer({ default: 0, label: 'Position' }),
    is_answerable: fields.boolean({ default: true, label: 'Answerable' }),
    last_synced_at: fields.string({ label: 'Last Synced At' }),
    sync_status: fields.enum(['synced', 'pending', 'error', 'never'], { default: 'never' }),
  },
});

/**
 * Discussion (GitHub Discussions)
 */
export const ProjectDiscussion = defineModel('project.discussion', {
  table: 'project_discussions',
  order: 'created_at desc',
  unique: [['repository', 'github_number']],
  fields: {
    project: fields.belongsTo(Project, { required: true, label: 'Project' }),
    repository: fields.belongsTo(Repository, { label: 'Repository' }),
    category: fields.belongsTo(DiscussionCategoryRef, { required: true, label: 'Category' }),

    github_id: fields.string({ required: true, unique: true, label: 'GitHub Discussion ID' }),
    github_number: fields.integer({ required: true, label: 'GitHub Discussion Number' }),
    github_url: fields.string({ required: true, label: 'GitHub URL' }),

    title: fields.string({ required: true, label: 'Title' }),
    body: fields.text({ label: 'Body' }),
    body_html: fields.text({ hidden: true, label: 'Body HTML' }),

    state: fields.enum(['open', 'closed', 'locked'], { default: 'open', label: 'State' }),
    state_reason: fields.enum(['resolved', 'duplicate', 'outdated'], { label: 'Close Reason' }),

    answer_comment_id: fields.integer({ label: 'Marked Answer Comment ID' }),
    answer_chosen_at: fields.string({ label: 'Answer Chosen At' }),
    answer_chosen_by: fields.belongsTo(User, { label: 'Answer Chosen By' }),
    answers: fields.hasMany(ProjectCommentRef, { foreignKey: 'discussion_id', label: 'Answers' }),

    author: fields.belongsTo(User, { required: true, label: 'Author' }),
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

    comments_count: fields.integer({ default: 0, label: 'Comments Count' }),
    reactions: fields.text({ hidden: true, label: 'Reactions JSON' }),

    is_pinned: fields.boolean({ default: false, label: 'Pinned' }),
    is_locked: fields.boolean({ default: false, label: 'Locked' }),
    lock_reason: fields.enum(['off_topic', 'too_heated', 'resolved', 'spam'], {
      label: 'Lock Reason',
    }),

    created_at: fields.string({ required: true, label: 'Created At' }),
    updated_at: fields.string({ required: true, label: 'Updated At' }),
    closed_at: fields.string({ label: 'Closed At' }),
    locked_at: fields.string({ label: 'Locked At' }),

    last_synced_at: fields.string({ label: 'Last Synced At' }),
    sync_status: fields.enum(['synced', 'pending', 'error', 'never'], { default: 'never' }),
  },
});

/**
 * Comment / Discussion (GitHub Issue Comments + PR Reviews + Discussions)
 */
export const ProjectComment = defineModel('project.comment', {
  table: 'project_comments',
  order: 'created_at asc',
  fields: {
    task: fields.belongsTo(ProjectTask, { label: 'Task (Issue/PR)' }),
    pull_request: fields.belongsTo(PullRequest, { label: 'Pull Request' }),
    discussion: fields.belongsTo(ProjectDiscussionRef, { label: 'Discussion' }),

    github_id: fields.string({ unique: true, label: 'GitHub Comment ID' }),
    github_url: fields.string({ label: 'GitHub URL' }),

    type: fields.enum(
      [
        'issue_comment',
        'pr_review',
        'pr_review_comment',
        'discussion_comment',
        'commit_comment',
        'gist_comment',
      ],
      { required: true, default: 'issue_comment', label: 'Comment Type' }
    ),

    body: fields.text({ required: true, label: 'Body (markdown)' }),
    body_html: fields.text({ hidden: true, label: 'Body HTML' }),
    body_text: fields.text({ hidden: true, label: 'Body Plain Text' }),

    author: fields.belongsTo(User, { required: true, label: 'Author' }),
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

    reactions: fields.text({ hidden: true, label: 'Reactions JSON' }),

    parent_comment: fields.belongsTo(ProjectCommentRef, { label: 'Parent Comment' }),
    replies: fields.hasMany(ProjectCommentRef, {
      foreignKey: 'parent_comment_id',
      label: 'Replies',
    }),

    // PR Review specific
    review_state: fields.enum(
      ['pending', 'commented', 'approved', 'changes_requested', 'dismissed'],
      {
        label: 'Review State',
      }
    ),
    review_commit_sha: fields.string({ label: 'Review Commit SHA' }),

    // Diff Position
    position: fields.integer({ label: 'Position in diff' }),
    original_position: fields.integer({ label: 'Original Position' }),
    path: fields.string({ label: 'File Path' }),
    line: fields.integer({ label: 'Line Number' }),
    side: fields.enum(['LEFT', 'RIGHT'], { label: 'Diff Side' }),
    start_line: fields.integer({ label: 'Start Line (multi-line)' }),
    start_side: fields.enum(['LEFT', 'RIGHT'], { label: 'Start Side' }),

    is_system: fields.boolean({ default: false, label: 'System Generated' }),
    system_action: fields.string({ label: 'System Action' }),

    created_at: fields.string({ required: true, label: 'Created At' }),
    updated_at: fields.string({ required: true, label: 'Updated At' }),
    deleted_at: fields.string({ label: 'Deleted At' }),

    last_synced_at: fields.string({ label: 'Last Synced At' }),
    sync_status: fields.enum(['synced', 'pending', 'error', 'never'], { default: 'never' }),
  },
});
