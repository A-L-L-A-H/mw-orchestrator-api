import { defineModel, fields } from '@moonwitness/orm';

/**
 * Repository (GitHub Repository)
 */
export const Repository = defineModel('project.repository', {
  table: 'project_repositories',
  order: 'full_name asc',
  fields: {
    github_id: fields.string({ required: true, unique: true, label: 'GitHub Repository ID' }),
    name: fields.string({ required: true, label: 'Repository Name' }),
    full_name: fields.string({ required: true, unique: true, label: 'Full Name (owner/repo)' }),
    owner: fields.string({ required: true, label: 'Owner (user/org)' }),
    description: fields.text({ label: 'Description' }),
    url: fields.string({ required: true, label: 'GitHub URL' }),
    clone_url: fields.string({ label: 'Clone URL' }),
    ssh_url: fields.string({ label: 'SSH URL' }),

    is_private: fields.boolean({ default: false, label: 'Private' }),
    is_fork: fields.boolean({ default: false, label: 'Fork' }),
    is_archived: fields.boolean({ default: false, label: 'Archived' }),
    is_disabled: fields.boolean({ default: false, label: 'Disabled' }),
    has_issues: fields.boolean({ default: true, label: 'Has Issues' }),
    has_projects: fields.boolean({ default: true, label: 'Has Projects' }),
    has_wiki: fields.boolean({ default: true, label: 'Has Wiki' }),
    has_pages: fields.boolean({ default: false, label: 'Has Pages' }),
    has_downloads: fields.boolean({ default: true, label: 'Has Downloads' }),

    default_branch: fields.string({ default: 'main', label: 'Default Branch' }),
    primary_language: fields.string({ label: 'Primary Language' }),
    languages: fields.text({ hidden: true, label: 'Languages JSON' }),

    stars_count: fields.integer({ default: 0, label: 'Stars' }),
    forks_count: fields.integer({ default: 0, label: 'Forks' }),
    watchers_count: fields.integer({ default: 0, label: 'Watchers' }),
    open_issues_count: fields.integer({ default: 0, label: 'Open Issues' }),

    topics: fields.text({ hidden: true, label: 'Topics JSON' }),
    license: fields.string({ label: 'License SPDX ID' }),

    last_synced_at: fields.string({ label: 'Last Synced At' }),
    sync_status: fields.enum(['synced', 'pending', 'error', 'never'], { default: 'never' }),
  },
});
