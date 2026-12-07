import { defineModel, fields, type BaseModel } from '@moonwitness/orm';
import { Company, User } from '@moonwitness/orm-base';
import { Project } from './project.js';
import { ProjectTask } from './task.js';

const ProjectRef = (): typeof BaseModel => Project;
const ProjectTaskRef = (): typeof BaseModel => ProjectTask;
const ProjectAgentSessionRef = (): typeof BaseModel => ProjectAgentSession;

export const AGENT_MODEL_TIERS = [
  'fast',
  'standard',
  'deep',
  'human',
  'flash',
  'neon',
  'argon',
] as const;

export const AGENT_SESSION_STATUSES = [
  'queued',
  'running',
  'waiting',
  'stalled',
  'errored',
  'completed',
  'failed',
  'cancelled',
] as const;

export const ESCALATION_SEVERITIES = ['info', 'warn', 'critical'] as const;

export const ESCALATION_STATES = ['open', 'acknowledged', 'resolved', 'dismissed'] as const;

export const ESCALATION_DECISIONS = ['retry', 'escalate', 'block', 'reassign', 'dismiss'] as const;

/**
 * Project Agent Session (WorkGraph v2 live agent telemetry & execution session)
 */
export const ProjectAgentSession = defineModel('project.agent_session', {
  table: 'project_agent_sessions',
  order: 'heartbeat_at desc, id desc',
  fields: {
    company: fields.belongsTo(Company, { label: 'Company' }),
    project: fields.belongsTo(ProjectRef, { required: true, label: 'Project' }),
    task: fields.belongsTo(ProjectTaskRef, { label: 'Task' }),
    session_key: fields.string({ required: true, unique: true, label: 'Session Key' }),
    parent_session_key: fields.string({ label: 'Parent Session Key' }),
    agent_name: fields.string({ required: true, label: 'Agent Name' }),
    model_tier: fields.enum(AGENT_MODEL_TIERS, { label: 'Model Tier' }),
    model_id: fields.string({ label: 'Model ID' }),
    status: fields.enum(AGENT_SESSION_STATUSES, {
      required: true,
      default: 'queued',
      label: 'Status',
    }),
    attempt: fields.integer({ default: 1, label: 'Attempt' }),
    tokens_in: fields.integer({ default: 0, label: 'Tokens In' }),
    tokens_out: fields.integer({ default: 0, label: 'Tokens Out' }),
    cost_usd: fields.string({ default: '0.0000', label: 'Cost (USD)' }),
    pid: fields.integer({ label: 'Process ID' }),
    host_id: fields.string({ label: 'Host ID' }),
    started_at: fields.string({ label: 'Started At' }),
    heartbeat_at: fields.string({ label: 'Heartbeat At' }),
    ended_at: fields.string({ label: 'Ended At' }),
    summary: fields.text({ label: 'Summary' }),
  },
});

/**
 * Project Escalation (WorkGraph v2 agent escalation & operator resolution record)
 */
export const ProjectEscalation = defineModel('project.escalation', {
  table: 'project_escalations',
  order: 'id desc',
  fields: {
    company: fields.belongsTo(Company, { label: 'Company' }),
    project: fields.belongsTo(ProjectRef, { required: true, label: 'Project' }),
    task: fields.belongsTo(ProjectTaskRef, { label: 'Task' }),
    session: fields.belongsTo(ProjectAgentSessionRef, { label: 'Agent Session' }),
    severity: fields.enum(ESCALATION_SEVERITIES, {
      required: true,
      default: 'warn',
      label: 'Severity',
    }),
    reason: fields.text({ required: true, label: 'Reason' }),
    from_tier: fields.enum(AGENT_MODEL_TIERS, { label: 'From Tier' }),
    to_tier: fields.enum(AGENT_MODEL_TIERS, { label: 'To Tier' }),
    state: fields.enum(ESCALATION_STATES, {
      required: true,
      default: 'open',
      label: 'State',
    }),
    decision: fields.enum(ESCALATION_DECISIONS, { label: 'Decision' }),
    resolved_by: fields.belongsTo(User, { label: 'Resolved By' }),
    resolved_at: fields.string({ label: 'Resolved At' }),
    resolution_note: fields.text({ label: 'Resolution Note' }),
  },
});
