import { describe, it, expect, expectTypeOf } from 'vitest';
import type { BaseModel } from '../src/base.model.js';
import {
  defineModel,
  fields,
  type DefinedModel,
  type ModelValues,
} from '../src/model-definition.js';

// Test models
const Parent = defineModel('test.parent', {
  table: 'test_parents',
  fields: { name: fields.string({ required: true, unique: true }) },
});

const Child = defineModel('test.child', {
  table: 'test_children',
  fields: { name: fields.string({ required: true }), parent: fields.belongsTo(Parent) },
});

// One-way forward references with thunks
const ForwardOrder = defineModel('test.forward_order', {
  table: 'test_forward_orders',
  fields: {
    name: fields.string({ required: true }),
    partner: fields.belongsTo(() => ForwardPartner),
    lines: fields.hasMany(() => ForwardLine, { foreignKey: 'order_id' }),
  },
});

const ForwardPartner = defineModel('test.forward_partner', {
  table: 'test_forward_partners',
  fields: {
    name: fields.string({ required: true }),
  },
});

const ForwardLine = defineModel('test.forward_line', {
  table: 'test_forward_lines',
  fields: {
    product: fields.string({ required: true }),
  },
});

// Direct model reference (not thunk)
const DirectParent = defineModel('test.direct_parent', {
  table: 'test_direct_parents',
  fields: {
    name: fields.string({ required: true }),
    children: fields.hasMany(Child, { foreignKey: 'parent_id' }),
  },
});

describe('Type inference for forward references', () => {
  it('belongsTo with direct model reference should infer correct instance type', () => {
    type ChildValues = ModelValues<typeof Child.fields>;
    expectTypeOf<ChildValues['parent']>().toEqualTypeOf<InstanceType<typeof Parent> | undefined>();
    expectTypeOf<ChildValues['parent']>().not.toEqualTypeOf<BaseModel | undefined>();
  });

  it('belongsTo with thunk forward reference should infer correct instance type', () => {
    type ForwardOrderValues = ModelValues<typeof ForwardOrder.fields>;
    expectTypeOf<ForwardOrderValues['partner']>().toEqualTypeOf<
      InstanceType<typeof ForwardPartner> | undefined
    >();
    expectTypeOf<ForwardOrderValues['partner']>().not.toEqualTypeOf<BaseModel | undefined>();
  });

  it('hasMany with direct model reference should infer correct instance type array', () => {
    type DirectParentValues = ModelValues<typeof DirectParent.fields>;
    expectTypeOf<DirectParentValues['children']>().toEqualTypeOf<
      InstanceType<typeof Child>[] | undefined
    >();
    expectTypeOf<DirectParentValues['children']>().not.toEqualTypeOf<BaseModel[] | undefined>();
  });

  it('hasMany with thunk forward reference should infer correct instance type array', () => {
    type ForwardOrderValues = ModelValues<typeof ForwardOrder.fields>;
    expectTypeOf<ForwardOrderValues['lines']>().toEqualTypeOf<
      InstanceType<typeof ForwardLine>[] | undefined
    >();
    expectTypeOf<ForwardOrderValues['lines']>().not.toEqualTypeOf<BaseModel[] | undefined>();
  });

  it('DefinedModel should preserve field types for belongsTo and hasMany thunks', () => {
    type ForwardOrderModel = DefinedModel<typeof ForwardOrder.fields>;
    type ForwardOrderInstance = InstanceType<typeof ForwardOrder>;
    expectTypeOf<ForwardOrderModel['fields']['partner']['target']>().toEqualTypeOf<
      typeof ForwardPartner | (() => typeof ForwardPartner)
    >();
    expectTypeOf<ForwardOrderModel['fields']['lines']['target']>().toEqualTypeOf<
      typeof ForwardLine | (() => typeof ForwardLine)
    >();
    expectTypeOf<ForwardOrderInstance['partner']>().toEqualTypeOf<
      InstanceType<typeof ForwardPartner> | undefined
    >();
    expectTypeOf<ForwardOrderInstance['lines']>().toEqualTypeOf<
      InstanceType<typeof ForwardLine>[] | undefined
    >();
    expectTypeOf<ForwardOrderInstance['partner_id']>().toEqualTypeOf<number | null | undefined>();
    expect(ForwardOrder.modelName).toBe('test.forward_order');
  });
});
