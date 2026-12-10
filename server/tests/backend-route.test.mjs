import assert from 'node:assert/strict';
import test from 'node:test';
import { describeBackendRoute, inferencePolicyFor, modelEndpointOrigin } from '../../extension/shared/backend-route.js';

test('a local URL alone never advertises verified on-device inference', () => {
  const local = { agentId: 'api', apiProvider: 'local', apiBaseUrl: 'http://127.0.0.1:11434/v1' };
  assert.equal(describeBackendRoute({ ...local, onDeviceVerified: true }).label, 'Local endpoint');
  assert.equal(describeBackendRoute({
    ...local, inferencePolicy: 'local-only', onDeviceVerified: false,
  }).label, 'On device only');
  assert.equal(describeBackendRoute({
    ...local, inferencePolicy: 'local-only', onDeviceVerified: true,
  }).label, 'On device');
});

test('switching to hosted inference leaves the on-device selection scoped to local requests', () => {
  const strict = { inferencePolicy: 'local-only', onDeviceVerified: true };
  const cli = { agentId: 'codex', ...strict };
  const hosted = { agentId: 'api', apiProvider: 'openai', ...strict };
  assert.equal(inferencePolicyFor(cli), '');
  assert.equal(inferencePolicyFor(hosted), '');
  assert.equal(describeBackendRoute(cli).label, 'Codex cloud');
  assert.equal(describeBackendRoute(hosted).label, 'OpenAI cloud');
  assert.equal(describeBackendRoute({ ...hosted, apiBaseUrl: 'https://example.invalid/v1' }).label, 'Custom endpoint');
});

test('endpoint credential ownership tracks origin including protocol and port', () => {
  const oldOrigin = modelEndpointOrigin('https://endpoint.invalid/v1');
  assert.equal(modelEndpointOrigin('https://endpoint.invalid/v2'), oldOrigin);
  assert.notEqual(modelEndpointOrigin('https://endpoint.invalid:2000/v1'), oldOrigin);
  assert.notEqual(modelEndpointOrigin('http://endpoint.invalid/v1'), oldOrigin);
  assert.equal(modelEndpointOrigin('https://user:secret@endpoint.invalid/v1'), '');
});
