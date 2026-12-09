import { describe, it, expect } from 'vitest';
import {
  GDRIVE_SCOPE,
  extractAppIdFromClientId,
  resolveGDriveConfig,
  isGDriveConfigured,
} from './config';

describe('gdrive config', () => {
  it('uses least-privilege drive.file scope only', () => {
    expect(GDRIVE_SCOPE).toBe('https://www.googleapis.com/auth/drive.file');
  });

  it('extracts numeric GCP project number (appId) from OAuth Client ID', () => {
    expect(
      extractAppIdFromClientId('123456789012-abcdefg12345.apps.googleusercontent.com'),
    ).toBe('123456789012');
    expect(extractAppIdFromClientId('  987654321-xyz.apps.googleusercontent.com  ')).toBe(
      '987654321',
    );
    expect(extractAppIdFromClientId('invalid-client-id')).toBe('');
    expect(extractAppIdFromClientId('')).toBe('');
  });

  it('resolves runtime override and validates configuration completeness', () => {
    const valid = resolveGDriveConfig({
      clientId: '123456789012-abc.apps.googleusercontent.com',
      apiKey: 'test-public-picker-key',
    });
    expect(valid.appId).toBe('123456789012');
    expect(isGDriveConfigured(valid)).toBe(true);

    const missingApiKey = resolveGDriveConfig({
      clientId: '123456789012-abc.apps.googleusercontent.com',
      apiKey: '',
    });
    expect(isGDriveConfigured(missingApiKey)).toBe(false);

    const badClientId = resolveGDriveConfig({
      clientId: 'not-a-numeric-prefix',
      apiKey: 'test-public-picker-key',
    });
    expect(isGDriveConfigured(badClientId)).toBe(false);
  });
});
