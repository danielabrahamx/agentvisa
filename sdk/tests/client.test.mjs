import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentVisaClient, Failure } from '../index.js';

const validOptions = {
  endpoint: 'https://gate.example',
  credential: 'a'.repeat(43),
  vendorOrigin: 'https://vendor.example',
  environment: 'public-demo',
  resolveRevisions: () => ({ policyVersion: 1, resourceRevisions: {} })
};

test('createAgentVisaClient rejects malformed credentials with Failure before any network call', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error('Unexpected fetch call for malformed credential');
  };
  try {
    for (const credential of [
      undefined,
      null,
      12345,
      '',
      'short',
      'a'.repeat(31),
      'a'.repeat(257),
      'Bearer ' + 'a'.repeat(43),
      'a'.repeat(42) + ' ',
      'a'.repeat(42) + '!',
      'a'.repeat(42) + '\n'
    ]) {
      await assert.rejects(
        createAgentVisaClient({ ...validOptions, credential }),
        error => {
          assert.equal(error instanceof Failure, true);
          assert.equal(error.code, 'invalid_credential');
          assert.equal(error.status, 400);
          return true;
        }
      );
    }
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('createAgentVisaClient preserves strict schema validation for non-credential option errors', async () => {
  await assert.rejects(
    createAgentVisaClient({ ...validOptions, unknownOption: true }),
    error => !(error instanceof Failure) && error.name === 'ZodError'
  );
  await assert.rejects(
    createAgentVisaClient({ ...validOptions, endpoint: 'not-an-origin' }),
    error => !(error instanceof Failure) && error.name === 'ZodError'
  );
});
