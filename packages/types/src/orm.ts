import type { Domain, JsonValue } from './domain.js';

/** Type names a generic UI renders; stable public contract of the metadata API. */
export type FieldType =
  | 'integer'
  | 'string'
  | 'boolean'
  | 'selection'
  | 'many2one'
  | 'one2many'
  | 'password'
  | 'datetime'
  | 'json';

export interface FieldMeta {
  /** Column name used in API payloads (e.g. `partner_id` for a relation). */
  name: string;
  type: FieldType;
  label: string;
  help?: string;
  required: boolean;
  readonly: boolean;
  unique: boolean;
  /** Accepted on write but never returned by the API. */
  writeOnly?: boolean;
  default?: JsonValue;
  selection?: { value: string; label: string }[];
  /** Target model for `many2one` and `one2many`. */
  relation?: string;
  /** Foreign key on target model for `one2many`. */
  foreignKey?: string;
  /** JSON Schema for `json` fields. */
  jsonSchema?: Record<string, unknown>;
  invisible?: Domain | boolean;
  readonlyIf?: Domain;
  requiredIf?: Domain;
}

export interface ListView {
  columns: string[];
  order?: string;
}

export interface FormSection {
  title?: string;
  fields: string[];
}

export interface FormView {
  sections: FormSection[];
}

export interface SearchFilter {
  label: string;
  domain: Domain;
}

export interface SearchView {
  /** Fields matched with `ilike` by the free-text search box. */
  fields: string[];
  filters: SearchFilter[];
}

export interface ViewSpec {
  title?: string;
  list?: Partial<ListView>;
  form?: Partial<FormView>;
  search?: Partial<SearchView>;
}

export interface ResolvedViews {
  model: string;
  title: string;
  fields: FieldMeta[];
  list: ListView;
  form: FormView;
  search: SearchView;
  actions?: string[];
}

export interface SeedReference {
  readonly $ref: string;
}

export interface AddonMenu {
  readonly model: string;
  readonly label?: string;
  readonly group: string;
  readonly sequence?: number;
  readonly developmentOnly?: boolean;
}

export interface ModelMenuInfo {
  label?: string;
  group: string;
  sequence: number;
  developmentOnly: boolean;
}
