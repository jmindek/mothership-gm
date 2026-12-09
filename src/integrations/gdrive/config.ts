// ─── Google Drive OAuth 2.0 Configuration ────────────────────────────────────
// Uses Google Identity Services (GIS) Token Client + Google Picker under the
// least-privilege `drive.file` scope. Values are injected via Vite env vars
// (.env.local in development, GitHub Repository Secrets in production deploys).

export const GDRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

export interface GDriveConfig {
  clientId: string;
  apiKey: string;
  appId: string;
}

/**
 * Extract the numeric GCP Project Number (required by Google Picker's setAppId
 * under drive.file scope) from an OAuth Web Client ID:
 *   "123456789012-abc...apps.googleusercontent.com" -> "123456789012"
 */
export function extractAppIdFromClientId(clientId: string): string {
  const trimmed = clientId.trim();
  const match = trimmed.match(/^(\d+)-/);
  return match ? match[1] : '';
}

export function getEnvGDriveConfig(): GDriveConfig {
  const clientId = (import.meta.env.VITE_GOOGLE_CLIENT_ID || '').trim();
  const apiKey = (import.meta.env.VITE_GOOGLE_API_KEY || '').trim();
  return {
    clientId,
    apiKey,
    appId: extractAppIdFromClientId(clientId),
  };
}

export function resolveGDriveConfig(override?: Partial<Pick<GDriveConfig, 'clientId' | 'apiKey'>>): GDriveConfig {
  const envCfg = getEnvGDriveConfig();
  const clientId = (override?.clientId ?? envCfg.clientId).trim();
  const apiKey = (override?.apiKey ?? envCfg.apiKey).trim();
  return {
    clientId,
    apiKey,
    appId: extractAppIdFromClientId(clientId),
  };
}

export function isGDriveConfigured(config: GDriveConfig = getEnvGDriveConfig()): boolean {
  return Boolean(config.clientId && config.apiKey && config.appId);
}
