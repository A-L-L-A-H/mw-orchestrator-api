import { defineView } from '@moonwitness/orm';
import {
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
} from './models/project-task.js';

export const views = [
  defineView(Project, {
    title: 'Projects',
    list: {
      columns: ['name', 'type', 'visibility', 'github_number', 'is_active', 'is_archived'],
      order: 'name asc',
    },
    form: {
      sections: [
        {
          title: 'Project',
          fields: [
            'name',
            'code',
            'external_ref',
            'source_kind',
            'target_branch',
            'description',
            'type',
            'visibility',
            'template',
          ],
        },
        {
          title: 'GitHub',
          fields: ['github_id', 'github_number', 'github_url', 'github_owner', 'github_repository'],
        },
        { title: 'Settings', fields: ['is_active', 'is_archived'] },
      ],
    },
    search: { fields: ['name', 'github_owner', 'github_repository'] },
  }),

  defineView(Repository, {
    title: 'Repositories',
    list: {
      columns: [
        'full_name',
        'owner',
        'is_private',
        'is_fork',
        'is_archived',
        'default_branch',
        'primary_language',
        'stars_count',
      ],
      order: 'full_name asc',
    },
    form: {
      sections: [
        {
          title: 'Repository',
          fields: ['name', 'full_name', 'owner', 'description', 'url', 'clone_url', 'ssh_url'],
        },
        {
          title: 'Features',
          fields: [
            'is_private',
            'is_fork',
            'is_archived',
            'is_disabled',
            'has_issues',
            'has_projects',
            'has_wiki',
            'has_pages',
            'has_downloads',
          ],
        },
        {
          title: 'Details',
          fields: ['default_branch', 'primary_language', 'license'],
        },
        {
          title: 'Stats',
          fields: ['stars_count', 'forks_count', 'watchers_count', 'open_issues_count'],
        },
      ],
    },
    search: { fields: ['name', 'full_name', 'owner', 'description'] },
  }),

  defineView(Milestone, {
    title: 'Milestones',
    list: {
      columns: [
        'title',
        'project',
        'repository',
        'state',
        'due_on',
        'open_issues',
        'closed_issues',
      ],
      order: 'due_on asc, title asc',
    },
    form: {
      sections: [
        {
          title: 'Milestone',
          fields: ['project', 'repository', 'title', 'description', 'state', 'due_on'],
        },
        { title: 'GitHub', fields: ['github_id', 'github_number', 'github_url'] },
        { title: 'Stats', fields: ['open_issues', 'closed_issues'] },
      ],
    },
    search: { fields: ['title', 'description'] },
  }),

  defineView(Iteration, {
    title: 'Iterations/Sprints',
    list: {
      columns: [
        'title',
        'project',
        'start_date',
        'end_date',
        'state',
        'committed_points',
        'completed_points',
      ],
      order: 'start_date desc',
    },
    form: {
      sections: [
        {
          title: 'Iteration',
          fields: ['project', 'title', 'description', 'start_date', 'end_date', 'state', 'goal'],
        },
        { title: 'GitHub', fields: ['github_id', 'github_number'] },
        { title: 'Points', fields: ['committed_points', 'completed_points'] },
      ],
    },
    search: { fields: ['title', 'description', 'goal'] },
  }),

  defineView(ProjectStatus, {
    title: 'Board Statuses',
    list: {
      columns: ['name', 'project', 'category', 'color', 'position', 'wip_limit'],
      order: 'position asc',
    },
    form: {
      sections: [
        {
          title: 'Status',
          fields: ['project', 'name', 'description', 'color', 'position', 'category'],
        },
        { title: 'Behavior', fields: ['wip_limit', 'auto_assign'] },
        { title: 'GitHub', fields: ['github_id'] },
      ],
    },
    search: { fields: ['name', 'description'] },
  }),

  defineView(Label, {
    title: 'Labels',
    list: {
      columns: ['name', 'project', 'repository', 'color', 'category', 'is_default'],
      order: 'name asc',
    },
    form: {
      sections: [
        {
          title: 'Label',
          fields: [
            'project',
            'repository',
            'name',
            'description',
            'color',
            'is_default',
            'category',
          ],
        },
        { title: 'GitHub', fields: ['github_id', 'github_url'] },
      ],
    },
    search: { fields: ['name', 'description'] },
  }),

  defineView(ProjectTask, {
    title: 'Issues & Tasks',
    list: {
      columns: [
        'number',
        'title',
        'type',
        'state',
        'project',
        'repository',
        'author',
        'assignees',
        'labels',
        'milestone',
        'iteration',
        'priority',
        'size',
        'story_points',
        'position',
      ],
      order: 'position asc, id desc',
    },
    form: {
      sections: [
        {
          title: 'Task',
          fields: [
            'project',
            'repository',
            'number',
            'title',
            'body',
            'type',
            'state',
            'state_reason',
          ],
        },
        { title: 'Assignment', fields: ['author', 'assignees', 'subscribers', 'labels'] },
        {
          title: 'Planning',
          fields: [
            'milestone',
            'iteration',
            'status',
            'priority',
            'size',
            'story_points',
            'position',
          ],
        },
        { title: 'Timeline', fields: ['started_at', 'closed_at', 'due_date', 'target_date'] },
        {
          title: 'GitHub',
          fields: [
            'github_id',
            'github_number',
            'github_url',
            'github_repository',
            'github_state',
            'github_locked',
            'github_locked_reason',
            'github_author_association',
          ],
        },
        { title: 'Hierarchy', fields: ['parent_task', 'sub_tasks'] },
        { title: 'Project v2', fields: ['project_item_id', 'project_number'] },
        { title: 'Time Tracking', fields: ['estimated_hours', 'logged_hours', 'remaining_hours'] },
        { title: 'Flags', fields: ['is_pinned', 'is_archived', 'locked', 'lock_reason'] },
        {
          title: 'WorkGraph v2',
          fields: [
            'code',
            'display_code',
            'work_status',
            'delivery_stage',
            'model_tier',
            'risk_tier',
            'attempts',
            'evidence_ref',
            'proof_sha256',
            'commit_sha',
          ],
        },
        { title: 'Sync', fields: ['last_synced_at', 'sync_status'] },
      ],
    },
    search: {
      fields: ['title', 'body', 'github_repository'],
      filters: [
        { label: 'Open', domain: [['state', '=', 'open']] },
        { label: 'Closed', domain: [['state', '=', 'closed']] },
        { label: 'Issues', domain: [['type', '=', 'issue']] },
        { label: 'Tasks', domain: [['type', '=', 'task']] },
        { label: 'Epics', domain: [['type', '=', 'epic']] },
        { label: 'Bugs', domain: [['type', '=', 'bug']] },
        { label: 'Features', domain: [['type', '=', 'feature']] },
      ],
    },
  }),

  defineView(ProjectTaskLabel, {
    title: 'Task Labels',
    list: { columns: ['task', 'label', 'added_by', 'added_at'], order: 'id asc' },
    form: {
      sections: [{ title: 'Assignment', fields: ['task', 'label', 'added_by', 'added_at'] }],
    },
    search: {},
  }),

  defineView(ProjectTaskAssignee, {
    title: 'Task Assignees',
    list: { columns: ['task', 'user', 'assigned_by', 'assigned_at', 'role'], order: 'id asc' },
    form: {
      sections: [
        { title: 'Assignment', fields: ['task', 'user', 'assigned_by', 'assigned_at', 'role'] },
      ],
    },
    search: {},
  }),

  defineView(ProjectTaskSubscriber, {
    title: 'Task Subscribers',
    list: { columns: ['task', 'user', 'subscribed_at', 'reason'], order: 'id asc' },
    form: {
      sections: [{ title: 'Subscription', fields: ['task', 'user', 'subscribed_at', 'reason'] }],
    },
    search: {},
  }),

  defineView(ProjectTaskDependency, {
    title: 'Task Dependencies',
    list: { columns: ['task', 'depends_on_task', 'kind'], order: 'id asc' },
    form: {
      sections: [{ title: 'Dependency', fields: ['task', 'depends_on_task', 'kind'] }],
    },
    search: {},
  }),

  defineView(PullRequest, {
    title: 'Pull Requests',
    list: {
      columns: [
        'github_number',
        'title',
        'state',
        'project',
        'repository',
        'author',
        'head_ref',
        'base_ref',
        'mergeable',
        'review_decision',
        'checks_status',
        'additions',
        'deletions',
        'changed_files',
      ],
      order: 'created_at desc',
    },
    form: {
      sections: [
        { title: 'Pull Request', fields: ['project', 'repository', 'title', 'body', 'state'] },
        {
          title: 'Branches',
          fields: ['head_ref', 'head_sha', 'head_repo', 'base_ref', 'base_sha', 'base_repo'],
        },
        {
          title: 'Merge',
          fields: ['mergeable', 'merged', 'merged_at', 'merged_by', 'merge_commit_sha'],
        },
        { title: 'Review & Checks', fields: ['review_decision', 'checks_status'] },
        {
          title: 'Stats',
          fields: [
            'additions',
            'deletions',
            'changed_files',
            'commits_count',
            'comments_count',
            'review_comments_count',
          ],
        },
        { title: 'Dates', fields: ['created_at', 'updated_at', 'closed_at'] },
        { title: 'Author', fields: ['author', 'author_association'] },
        {
          title: 'Relations',
          fields: ['assignees', 'reviewers', 'labels', 'milestone', 'linked_task'],
        },
        { title: 'GitHub', fields: ['github_id', 'github_number', 'github_url'] },
        { title: 'Sync', fields: ['last_synced_at', 'sync_status'] },
      ],
    },
    search: {
      fields: ['title', 'body', 'head_ref', 'base_ref'],
      filters: [
        { label: 'Open', domain: [['state', '=', 'open']] },
        { label: 'Closed', domain: [['state', '=', 'closed']] },
        { label: 'Merged', domain: [['state', '=', 'merged']] },
        { label: 'Draft', domain: [['state', '=', 'draft']] },
      ],
    },
  }),

  defineView(PullRequestAssignee, {
    title: 'PR Assignees',
    list: { columns: ['pull_request', 'user', 'assigned_at'], order: 'id asc' },
    form: { sections: [{ title: 'Assignment', fields: ['pull_request', 'user', 'assigned_at'] }] },
    search: {},
  }),

  defineView(PullRequestReviewer, {
    title: 'PR Reviewers',
    list: {
      columns: ['pull_request', 'user', 'team', 'state', 'requested_at', 'reviewed_at'],
      order: 'id asc',
    },
    form: {
      sections: [
        {
          title: 'Review',
          fields: ['pull_request', 'user', 'team', 'state', 'requested_at', 'reviewed_at'],
        },
      ],
    },
    search: {},
  }),

  defineView(PullRequestLabel, {
    title: 'PR Labels',
    list: { columns: ['pull_request', 'label'], order: 'id asc' },
    form: { sections: [{ title: 'Assignment', fields: ['pull_request', 'label'] }] },
    search: {},
  }),

  defineView(DiscussionCategory, {
    title: 'Discussion Categories',
    list: {
      columns: ['name', 'project', 'repository', 'type', 'emoji', 'position', 'is_answerable'],
      order: 'position asc',
    },
    form: {
      sections: [
        {
          title: 'Category',
          fields: [
            'project',
            'repository',
            'name',
            'description',
            'emoji',
            'type',
            'position',
            'is_answerable',
          ],
        },
      ],
    },
    search: { fields: ['name', 'description'] },
  }),

  defineView(ProjectDiscussion, {
    title: 'Discussions',
    list: {
      columns: [
        'github_number',
        'title',
        'state',
        'project',
        'repository',
        'category',
        'author',
        'comments_count',
        'is_pinned',
        'is_locked',
      ],
      order: 'created_at desc',
    },
    form: {
      sections: [
        {
          title: 'Discussion',
          fields: ['project', 'repository', 'category', 'title', 'body', 'state', 'state_reason'],
        },
        { title: 'Answer', fields: ['answer_comment_id', 'answer_chosen_at', 'answer_chosen_by'] },
        { title: 'Author', fields: ['author', 'author_association'] },
        { title: 'Stats', fields: ['comments_count'] },
        { title: 'Flags', fields: ['is_pinned', 'is_locked', 'lock_reason'] },
        { title: 'Dates', fields: ['created_at', 'updated_at', 'closed_at', 'locked_at'] },
        { title: 'GitHub', fields: ['github_id', 'github_number', 'github_url'] },
        { title: 'Sync', fields: ['last_synced_at', 'sync_status'] },
      ],
    },
    search: {
      fields: ['title', 'body'],
      filters: [
        { label: 'Open', domain: [['state', '=', 'open']] },
        { label: 'Closed', domain: [['state', '=', 'closed']] },
        { label: 'Locked', domain: [['state', '=', 'locked']] },
      ],
    },
  }),

  defineView(ProjectComment, {
    title: 'Comments',
    list: {
      columns: ['type', 'task', 'pull_request', 'author', 'created_at', 'review_state'],
      order: 'created_at asc',
    },
    form: {
      sections: [
        { title: 'Comment', fields: ['task', 'pull_request', 'type', 'body', 'author'] },
        { title: 'Review', fields: ['review_state', 'review_commit_sha'] },
        {
          title: 'Diff Position',
          fields: [
            'position',
            'original_position',
            'path',
            'line',
            'side',
            'start_line',
            'start_side',
          ],
        },
        { title: 'Thread', fields: ['parent_comment', 'replies'] },
        { title: 'System', fields: ['is_system', 'system_action'] },
        { title: 'Dates', fields: ['created_at', 'updated_at', 'deleted_at'] },
        { title: 'GitHub', fields: ['github_id', 'github_url'] },
        { title: 'Sync', fields: ['last_synced_at', 'sync_status'] },
      ],
    },
    search: { fields: ['body', 'body_text'] },
  }),

  defineView(ProjectView, {
    title: 'Project Views',
    list: { columns: ['name', 'project', 'type', 'is_public', 'position'], order: 'position asc' },
    form: {
      sections: [
        {
          title: 'View',
          fields: ['project', 'name', 'description', 'type', 'is_public', 'position'],
        },
        {
          title: 'Layout',
          fields: ['group_by', 'sort_by', 'sort_direction', 'row_height'],
        },
        { title: 'GitHub', fields: ['github_id'] },
        { title: 'Created By', fields: ['created_by'] },
      ],
    },
    search: { fields: ['name', 'description'] },
  }),

  defineView(ProjectField, {
    title: 'Custom Fields',
    list: {
      columns: ['name', 'project', 'data_type', 'is_required', 'is_hidden', 'position'],
      order: 'position asc',
    },
    form: {
      sections: [
        {
          title: 'Field',
          fields: [
            'project',
            'name',
            'description',
            'data_type',
            'is_required',
            'is_hidden',
            'position',
          ],
        },
        { title: 'GitHub', fields: ['github_id'] },
        { title: 'Sync', fields: ['last_synced_at', 'sync_status'] },
      ],
    },
    search: { fields: ['name', 'description'] },
  }),

  defineView(WebhookEvent, {
    title: 'Webhook Events',
    list: {
      columns: [
        'github_delivery_id',
        'github_event',
        'github_event_action',
        'status',
        'attempts',
        'project',
        'repository',
        'task',
        'pull_request',
        'received_at',
      ],
      order: 'received_at desc',
    },
    form: {
      sections: [
        {
          title: 'Event',
          fields: [
            'github_delivery_id',
            'github_event',
            'github_event_action',
            'payload',
            'payload_hash',
          ],
        },
        {
          title: 'Processing',
          fields: ['status', 'attempts', 'last_attempt_at', 'next_retry_at'],
        },
        { title: 'Context', fields: ['project', 'repository', 'task', 'pull_request'] },
        { title: 'Timestamps', fields: ['received_at', 'processed_at', 'completed_at'] },
      ],
    },
    search: { fields: ['github_delivery_id', 'github_event', 'error'] },
  }),

  defineView(SyncLog, {
    title: 'Sync Logs',
    list: {
      columns: [
        'type',
        'status',
        'project',
        'repository',
        'total_items',
        'created_items',
        'updated_items',
        'deleted_items',
        'error_items',
        'started_at',
        'completed_at',
        'duration_ms',
      ],
      order: 'started_at desc',
    },
    form: {
      sections: [
        { title: 'Sync', fields: ['project', 'repository', 'type', 'status', 'cursor', 'since'] },
        {
          title: 'Stats',
          fields: [
            'total_items',
            'created_items',
            'updated_items',
            'deleted_items',
            'skipped_items',
            'error_items',
          ],
        },
        { title: 'Timing', fields: ['started_at', 'completed_at', 'duration_ms'] },
        { title: 'Trigger', fields: ['triggered_by', 'trigger_reason'] },
      ],
    },
    search: { fields: ['trigger_reason', 'last_error'] },
  }),

  defineView(ProjectAgentSession, {
    title: 'Agent Sessions',
    list: {
      columns: [
        'session_key',
        'agent_name',
        'project',
        'task',
        'model_tier',
        'model_id',
        'status',
        'attempt',
        'tokens_in',
        'tokens_out',
        'cost_usd',
        'heartbeat_at',
      ],
      order: 'heartbeat_at desc, id desc',
    },
    form: {
      sections: [
        {
          title: 'Session',
          fields: [
            'company',
            'project',
            'task',
            'session_key',
            'parent_session_key',
            'agent_name',
            'status',
            'attempt',
          ],
        },
        {
          title: 'Model & Usage',
          fields: ['model_tier', 'model_id', 'tokens_in', 'tokens_out', 'cost_usd'],
        },
        {
          title: 'Runtime',
          fields: ['pid', 'host_id', 'started_at', 'heartbeat_at', 'ended_at', 'summary'],
        },
      ],
    },
    search: {
      fields: ['session_key', 'agent_name', 'model_id', 'host_id', 'summary'],
      filters: [
        { label: 'Running', domain: [['status', '=', 'running']] },
        { label: 'Stalled', domain: [['status', '=', 'stalled']] },
        { label: 'Failed', domain: [['status', '=', 'failed']] },
      ],
    },
  }),

  defineView(ProjectEscalation, {
    title: 'Escalations',
    list: {
      columns: [
        'project',
        'task',
        'session',
        'severity',
        'state',
        'decision',
        'from_tier',
        'to_tier',
        'resolved_by',
        'resolved_at',
      ],
      order: 'id desc',
    },
    form: {
      sections: [
        {
          title: 'Escalation',
          fields: [
            'company',
            'project',
            'task',
            'session',
            'severity',
            'reason',
            'from_tier',
            'to_tier',
          ],
        },
        {
          title: 'Resolution',
          fields: ['state', 'decision', 'resolved_by', 'resolved_at', 'resolution_note'],
        },
      ],
    },
    search: {
      fields: ['reason', 'resolution_note'],
      filters: [
        { label: 'Open', domain: [['state', '=', 'open']] },
        { label: 'Critical', domain: [['severity', '=', 'critical']] },
      ],
    },
  }),
];
