import { expect, it } from 'vitest';

import { reportJobQueue } from './job-queue-report.js';

it('reports counters and the age of the oldest due job per kind', () => {
  const now = new Date('2026-12-22T10:00:00.000Z');
  const counters = { pending: 2, running: 1, dead: 3 };
  expect(
    reportJobQueue(
      [
        {
          kind: 'synthetic.run',
          ...counters,
          oldestDueAt: new Date('2026-12-22T09:59:30.000Z'),
        },
        { kind: 'synthetic.idle', ...counters, oldestDueAt: null },
      ],
      now,
    ),
  ).toEqual([
    {
      action: 'job_queue_summary',
      kind: 'synthetic.run',
      ...counters,
      oldestDueAgeMs: 30_000,
    },
    {
      action: 'job_queue_summary',
      kind: 'synthetic.idle',
      ...counters,
      oldestDueAgeMs: null,
    },
  ]);
});
