import { expect, test } from 'vitest';
import { createAdapter, type AdapterConfig } from '../../src/platform/adapter.js';

const config: AdapterConfig = {
  kind: 'gitlab',
  rules: [
    { re: /^X (?<pr>\d+): (?<title>.+)$/, on: 'subject', title: 'group' },
    { re: /See merge request \S*!(?<pr>\d+)/, on: 'message', title: 'subject' },
  ],
  previewRef: (pr) => `refs/x/${pr}`,
  fetchPreview: () => ({ error: 'PR_REF_UNAVAILABLE' }),
  detailsCommand: (pr) => ({ cmd: 'fake', args: ['show', String(pr)] }),
  mapDetails: (j) =>
    typeof j.n === 'number'
      ? { pr: j.n, title: String(j.t ?? ''), state: 'merged', body: '', base: 'main', merged_at: null }
      : null,
  cli: { source: 'glab', unavailable: 'PLATFORM_CLI_UNAVAILABLE', needsKey: 'analyze.needsGh' },
};

test('subject rule with title group', () => {
  expect(createAdapter(config).parseMergeSubject('X 3: hi', '')).toEqual({ pr: 3, title: 'hi' });
});

test('message rule finds the number in the body', () => {
  const a = createAdapter(config);
  expect(a.parseMergeSubject('Merge branch x', 'See merge request g/p!9')).toEqual({ pr: 9, title: 'Merge branch x' });
  expect(a.parseMergeSubject('nothing', 'nothing')).toBeNull();
});

test('fetchPrDetails: failure, unmappable JSON and valid JSON', async () => {
  expect(await createAdapter(config, () => ({ code: 1, stdout: '' })).fetchPrDetails(1, '.')).toEqual({
    unavailable: 'PLATFORM_CLI_UNAVAILABLE',
  });
  expect(await createAdapter(config, () => ({ code: 0, stdout: '{}' })).fetchPrDetails(1, '.')).toEqual({
    unavailable: 'PLATFORM_CLI_UNAVAILABLE',
  });
  const d = await createAdapter(config, () => ({ code: 0, stdout: '{"n":4,"t":"T"}' })).fetchPrDetails(4, '.');
  expect(d).toMatchObject({ pr: 4, title: 'T', source: 'glab' });
});
