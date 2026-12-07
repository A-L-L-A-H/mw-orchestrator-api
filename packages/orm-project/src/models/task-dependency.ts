import { defineModel, fields, type BaseModel } from '@moonwitness/orm';
import { ProjectTask } from './task.js';

const ProjectTaskRef = (): typeof BaseModel => ProjectTask;

/**
 * Project Task Dependency DAG Edge (first-class WorkGraph dependency)
 */
export const ProjectTaskDependency = defineModel('project.task_dependency', {
  table: 'project_task_dependencies',
  order: 'id asc',
  unique: [['task', 'depends_on_task']],
  fields: {
    task: fields.belongsTo(ProjectTaskRef, { required: true, label: 'Task' }),
    depends_on_task: fields.belongsTo(ProjectTaskRef, { required: true, label: 'Depends On Task' }),
    kind: fields.enum(['hard', 'soft', 'blocks'], {
      required: true,
      default: 'hard',
      label: 'Dependency Kind',
    }),
  },
});
