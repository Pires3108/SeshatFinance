import { expect, it } from 'vitest';

import { parseCounterparties } from './counterparty-contract';

const base = {
  email: 'pessoa@example.test',
  document: '000',
  type: 'person',
  status: 'active',
  anonymizedAt: null,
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

it('lists eliminated ones only in the trash view and never anonymized ones', () => {
  const body = [
    { ...base, id: 'a', name: 'Ativa' },
    { ...base, id: 'e', name: 'Na lixeira', status: 'eliminated' },
    {
      ...base,
      id: 'x',
      name: 'Entidade anonimizada',
      status: 'eliminated',
      anonymizedAt: '2026-12-01T00:00:00.000Z',
    },
  ];
  expect(parseCounterparties(body)?.map((item) => item.id)).toEqual(['a']);
  expect(parseCounterparties(body, 'trashed')?.map((item) => item.id)).toEqual([
    'e',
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
  expect(
    parseCounterparties([{ ...base, id: 'a', name: 'X', anonymizedAt: 1 }]),
  ).toBeNull();
  expect(
    parseCounterparties([
      { ...base, id: 'a', name: 'X', anonymizedAt: undefined },
    ]),
  ).toBeNull();
});
