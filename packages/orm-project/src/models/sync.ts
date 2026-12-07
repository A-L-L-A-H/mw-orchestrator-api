import { defineModel, fields } from '@moonwitness/orm';
import { User } from '@moonwitness/orm-base';
import { Project } from './project.js';
import { Repository } from './repository.js';
import { ProjectTask } from './task.js';
import { PullRequest } from './pull-request.js';

/**
 * Webhook Event Log (GitHub Webhook Processing)
 */
export const WebhookEvent = defineModel('project.webhook_event', {
  table: 'project_webhook_events',
  order: 'received_at desc',
  fields: {
    github_delivery_id: fields.string({
      required: true,
      unique: true,
      label: 'GitHub Delivery ID',
    }),
    github_event: fields.string({ required: true, label: 'GitHub Event' }),
    github_event_action: fields.string({ label: 'Event Action' }),
    payload: fields.text({ required: true, label: 'Payload JSON' }),
    payload_hash: fields.string({ label: 'Payload SHA256' }),
    status: fields.enum(['pending', 'processing', 'completed', 'failed', 'retrying', 'dead'], {
      default: 'pending',
      label: 'Processing Status',
    }),
    attempts: fields.integer({ default: 0, label: 'Retry Attempts' }),
    last_attempt_at: fields.string({ label: 'Last Attempt At' }),
    next_retry_at: fields.string({ label: 'Next Retry At' }),
    error: fields.text({ hidden: true, label: 'Error Message' }),
    error_stack: fields.text({ hidden: true, label: 'Error Stack' }),
    project: fields.belongsTo(Project, { label: 'Project' }),
    repository: fields.belongsTo(Repository, { label: 'Repository' }),
    task: fields.belongsTo(ProjectTask, { label: 'Task' }),
    pull_request: fields.belongsTo(PullRequest, { label: 'Pull Request' }),
    received_at: fields.string({ required: true, label: 'Received At' }),
    processed_at: fields.string({ label: 'Processed At' }),
    completed_at: fields.string({ label: 'Completed At' }),
  },
});

/**
 * Sync Log (GitHub Sync Operations Tracking)
 */
export const SyncLog = defineModel('project.sync_log', {
  table: 'project_sync_logs',
  order: 'started_at desc',
  fields: {
    project: fields.belongsTo(Project, { label: 'Project' }),
    repository: fields.belongsTo(Repository, { label: 'Repository' }),
    type: fields.enum(['full', 'incremental', 'webhook', 'manual', 'retry'], {
      required: true,
      label: 'Sync Type',
    }),
    status: fields.enum(['pending', 'running', 'completed', 'failed', 'partial', 'cancelled'], {
      default: 'pending',
      label: 'Status',
    }),
    total_items: fields.integer({ default: 0, label: 'Total Items' }),
    created_items: fields.integer({ default: 0, label: 'Created' }),
    updated_items: fields.integer({ default: 0, label: 'Updated' }),
    deleted_items: fields.integer({ default: 0, label: 'Deleted' }),
    skipped_items: fields.integer({ default: 0, label: 'Skipped' }),
    error_items: fields.integer({ default: 0, label: 'Errors' }),
    cursor: fields.string({ label: 'Pagination Cursor' }),
    since: fields.string({ label: 'Since Timestamp' }),
    errors: fields.text({ hidden: true, label: 'Errors JSON' }),
    last_error: fields.text({ hidden: true, label: 'Last Error' }),
    started_at: fields.string({ required: true, label: 'Started At' }),
    completed_at: fields.string({ label: 'Completed At' }),
    duration_ms: fields.integer({ label: 'Duration (ms)' }),
    triggered_by: fields.belongsTo(User, { label: 'Triggered By' }),
    trigger_reason: fields.string({ label: 'Trigger Reason' }),
  },
});
