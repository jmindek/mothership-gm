import { GDRIVE_SCOPE } from './config';

// ─── Minimal Google Identity Services (GIS) Types ────────────────────────────

interface GisTokenResponse {
  access_token?: string;
  expires_in?: number | string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

interface GisErrorResponse {
  type: 'popup_failed_to_open' | 'popup_closed' | 'unknown';
  message?: string;
}

interface GisTokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: '' | 'none' | 'consent' | 'select_account' }) => void;
}

interface GisOAuth2Api {
  initTokenClient: (config: {
    client_id: string;
    scope: string;
    callback: (response: GisTokenResponse) => void;
    error_callback?: (error: GisErrorResponse) => void;
  }) => GisTokenClient;
  hasGrantedAllScopes?: (tokenResponse: GisTokenResponse, firstScope: string, ...rest: string[]) => boolean;
  revoke: (accessToken: string, done?: () => void) => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: GisOAuth2Api;
      };
      // Picker types live in picker.ts
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      picker?: any;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    gapi?: any;
  }
}

export interface GDriveAuthToken {
  accessToken: string;
  expiresAt: number;
  scope: string;
}

const GIS_SCRIPT_SRC = 'https://accounts.google.com/gsi/client';
const EXPIRY_SAFETY_MARGIN_MS = 60_000;

const scriptLoadCache = new Map<string, Promise<void>>();

/**
 * Lazily inject an external script tag (only when the user initiates Google Drive).
 * Cleans up failed loads so subsequent retries work.
 */
export function loadExternalScript(src: string): Promise<void> {
  const existing = scriptLoadCache.get(src);
  if (existing) return existing;

  const promise = new Promise<void>((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('Google Drive integration requires a browser environment.'));
      return;
    }

    const alreadyPresent = document.querySelector(`script[src="${src}"]`);
    if (alreadyPresent) {
      resolve();
      return;
    }

    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      scriptLoadCache.delete(src);
      reject(new Error(`Failed to load Google script: ${src}. Check network or Content-Security-Policy.`));
    };
    document.head.appendChild(script);
  });

  scriptLoadCache.set(src, promise);
  return promise;
}

export function isTokenFresh(token: GDriveAuthToken | null, now = Date.now()): boolean {
  if (!token || !token.accessToken) return false;
  return now < token.expiresAt - EXPIRY_SAFETY_MARGIN_MS;
}

/**
 * Request an in-memory Google Drive access token via GIS popup under drive.file scope.
 */
export async function requestDriveAccessToken(
  clientId: string,
  prompt: '' | 'consent' | 'select_account' = '',
): Promise<GDriveAuthToken> {
  if (!clientId.trim()) {
    throw new Error('Google OAuth Client ID is not configured.');
  }

  await loadExternalScript(GIS_SCRIPT_SRC);

  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) {
    throw new Error('Google Identity Services failed to initialize.');
  }

  return new Promise<GDriveAuthToken>((resolve, reject) => {
    let settled = false;
    const finishResolve = (val: GDriveAuthToken) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    const finishReject = (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const client = oauth2.initTokenClient({
      client_id: clientId.trim(),
      scope: GDRIVE_SCOPE,
      callback: (response: GisTokenResponse) => {
        if (response.error) {
          finishReject(new Error(response.error_description || `Google OAuth error: ${response.error}`));
          return;
        }
        if (!response.access_token) {
          finishReject(new Error('Google OAuth did not return an access token.'));
          return;
        }

        const hasScope =
          typeof oauth2.hasGrantedAllScopes === 'function'
            ? oauth2.hasGrantedAllScopes(response, GDRIVE_SCOPE)
            : (response.scope || '').split(/\s+/).includes(GDRIVE_SCOPE);

        if (!hasScope) {
          finishReject(
            new Error('Google Drive file permission (drive.file) was not granted. Please approve access to continue.'),
          );
          return;
        }

        const expiresInSec = Math.max(60, Number(response.expires_in) || 3600);
        finishResolve({
          accessToken: response.access_token,
          expiresAt: Date.now() + expiresInSec * 1000,
          scope: response.scope || GDRIVE_SCOPE,
        });
      },
      error_callback: (err: GisErrorResponse) => {
        if (err.type === 'popup_closed') {
          finishReject(new Error('Google sign-in popup was closed before completing authorization.'));
        } else if (err.type === 'popup_failed_to_open') {
          finishReject(new Error('Google sign-in popup was blocked by your browser. Allow popups for this site.'));
        } else {
          finishReject(new Error(err.message || 'Google sign-in failed.'));
        }
      },
    });

    client.requestAccessToken({ prompt });
  });
}

/**
 * Revoke an access token on disconnect (never sends token in URL query string).
 */
export async function revokeDriveAccessToken(accessToken: string): Promise<void> {
  if (!accessToken) return;

  const oauth2 = typeof window !== 'undefined' ? window.google?.accounts?.oauth2 : undefined;
  if (oauth2 && typeof oauth2.revoke === 'function') {
    await new Promise<void>((resolve) => {
      try {
        oauth2.revoke(accessToken, () => resolve());
      } catch {
        resolve();
      }
    });
    return;
  }

  // Fallback direct POST revocation (token in form body, never query string)
  try {
    await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: accessToken }),
    });
  } catch {
    // Best-effort revocation; local in-memory state is always cleared regardless
  }
}
