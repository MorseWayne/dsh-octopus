import { test } from 'node:test';
import { verifyNativeCredentialRouting } from './fixtures/octopus-agy-credentials.ts';

test('native host reuses host credentials and routes primary and child turns through the selected account',
  t => verifyNativeCredentialRouting(t, 'host'));
