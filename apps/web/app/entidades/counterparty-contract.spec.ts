import { expect, it } from 'vitest';

import { parseCounterparties } from './counterparty-contract';

const base = {
  email: 'pessoa@example.test',
  document: '000',
  type: 'person',
  status: 'active',
};

it('keeps only the displayed fields, hides merged ones and sorts by name', () => {
  expect(
    parseCounterparties([
      { ...base, id: 'b', name: 'Zélia' },
      { ...base, id: 'a', name: 'Ána', status: 'inactive' },
      { ...base, id: 'c', name: 'Antiga', status: 'merged' },
    ]),
  ).toEqual([
    { id: 'a', name: 'Ána', type: 'person', status: 'inactive' },
    { id: 'b', name: 'Zélia', type: 'person', status: 'active' },
  ]);
});

it('rejects bodies that are not a list of counterparties', () => {
  expect(parseCounterparties({ items: [] })).toBeNull();
  expect(
    parseCounterparties([{ ...base, id: 'a', name: 'X', type: 'toString' }]),
  ).toBeNull();
  expect(parseCounterparties([{ ...base, id: 'a', name: 1 }])).toBeNull();
  expect(
    parseCounterparties([{ ...base, id: 'a', name: 'X', status: 'other' }]),
  ).toBeNull();
});
