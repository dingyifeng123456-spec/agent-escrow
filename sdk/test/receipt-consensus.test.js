import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertExecutionSucceeded,
  executionResultName,
} from '../src/index.js';

const HASH = `0x${'cd'.repeat(32)}`;
const OK = {
  status: 7,
  statusName: 'FINALIZED',
  result: 1,
  resultName: 'MAJORITY_AGREE',
  txExecutionResult: 1,
  txExecutionResultName: 'FINISHED_WITH_RETURN',
};

// Audit 2026-12-14 (deal #6 accept): the consensus failure
// set missed DETERMINISTIC_VIOLATION and only the resultName
// string was read, so a numeric consensus failure with a
// missing/contradicting name could be read as success.
test('consensus failure by name or number is a failure', () => {
  assert.equal(assertExecutionSucceeded(OK, { hash: HASH }).succeeded, true);
  for (const receipt of [
    { ...OK, resultName: 'DETERMINISTIC_VIOLATION', result: 4 },
    { ...OK, resultName: undefined, result: 4 },
    { ...OK, resultName: 'MAJORITY_AGREE', result: 2 },
    { ...OK, resultName: undefined, result: 5 },
  ]) {
    assert.throws(
      () => assertExecutionSucceeded(receipt, { hash: HASH }),
      (error) => error.code === 'execution_failed',
      JSON.stringify(receipt),
    );
  }
});

test('execution name cannot mask a failing numeric result', () => {
  assert.equal(
    executionResultName({
      txExecutionResultName: 'FINISHED_WITH_RETURN',
      txExecutionResult: 2,
    }),
    'FINISHED_WITH_ERROR',
  );
  assert.throws(
    () => assertExecutionSucceeded(
      { ...OK, txExecutionResult: 2 },
      { hash: HASH },
    ),
    (error) => error.code === 'execution_failed',
  );
});
