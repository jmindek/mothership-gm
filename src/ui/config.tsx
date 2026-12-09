import React, { useState } from 'react';
import { DEFAULT_LITELLM_CONFIG, type LLMConfig } from '../ai/llm/openai-compatible';
import { useGDrive } from './gdrive-context';

// ─── Configuration Panel ─────────────────────────────────────────────────────

interface ConfigPanelProps {
  config: LLMConfig;
  onSave: (config: LLMConfig) => void;
  onTest: (config: LLMConfig) => Promise<boolean>;
  isAvailable: boolean;
  onClose?: () => void;
}

export function ConfigPanel({ config, onSave, onTest, isAvailable, onClose }: ConfigPanelProps) {
  const gdrive = useGDrive();
  const [localConfig, setLocalConfig] = useState<LLMConfig>(config || DEFAULT_LITELLM_CONFIG);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [showDriveOverride, setShowDriveOverride] = useState(false);
  const [overrideClientId, setOverrideClientId] = useState(gdrive.config.clientId);
  const [overrideApiKey, setOverrideApiKey] = useState(gdrive.config.apiKey);

  const handleSave = () => {
    onSave(localConfig);
    setTestResult('Configuration saved to active session');
    setTimeout(() => {
      if (onClose) onClose();
    }, 700);
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await onTest(localConfig);
      setTestResult(result ? 'Connected to Warden endpoint!' : 'Connection failed');
    } catch {
      setTestResult('Connection failed');
    } finally {
      setTesting(false);
    }
  };

  const updateConfig = (key: keyof LLMConfig, value: string | number) => {
    setLocalConfig({ ...localConfig, [key]: value });
  };

  const handleApplyDriveOverride = () => {
    gdrive.setRuntimeOverride({
      clientId: overrideClientId.trim(),
      apiKey: overrideApiKey.trim(),
    });
    setShowDriveOverride(false);
  };

  return (
    <div style={styles.container}>
      <div style={styles.header}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span className="mosh-tag mosh-tag-yellow">COMM LINK</span>
          <h3 style={styles.title}>WARDEN LLM &amp; STORAGE CONFIGURATION</h3>
        </div>
        {onClose && (
          <button onClick={onClose} className="mosh-btn" style={{ padding: '4px 8px', fontSize: '10px' }}>
            [ CLOSE X ]
          </button>
        )}
      </div>

      {isAvailable && (
        <div style={styles.available}>
          <span className="mosh-led-green mosh-led-blink" />
          <span>Local LLM server detected and reachable</span>
        </div>
      )}

      <div style={styles.field}>
        <label style={styles.label}>BASE URL (OPENAI COMPATIBLE)</label>
        <input
          type="text"
          value={localConfig.baseUrl}
          onChange={(e) => updateConfig('baseUrl', e.target.value)}
          placeholder="http://localhost:4000"
          style={styles.input}
        />
        <span style={styles.hint}>
          AWS Proxy: /api/llm (server-side key) | LiteLLM: http://localhost:4000 | Ollama: http://localhost:11434/v1
        </span>
      </div>

      <div style={styles.field}>
        <label style={styles.label}>MODEL IDENTIFIER (BLANK = SERVER DEFAULT FOR /api/llm)</label>
        <input
          type="text"
          value={localConfig.model}
          onChange={(e) => updateConfig('model', e.target.value)}
          placeholder="Leave blank to use AWS proxy default model"
          style={styles.input}
        />
      </div>

      <div style={styles.field}>
        <label style={styles.label}>API KEY (NOT NEEDED FOR /api/llm PROXY OR LOCAL SERVERS)</label>
        <input
          type="password"
          value={localConfig.apiKey}
          onChange={(e) => updateConfig('apiKey', e.target.value)}
          placeholder="Managed server-side when using /api/llm"
          style={styles.input}
        />
      </div>

      <div style={styles.field}>
        <label style={styles.label}>TEMPERATURE: {localConfig.temperature}</label>
        <input
          type="range"
          min="0"
          max="1.5"
          step="0.05"
          value={localConfig.temperature}
          onChange={(e) => updateConfig('temperature', parseFloat(e.target.value))}
          style={styles.slider}
        />
      </div>

      <div style={styles.field}>
        <label style={styles.label}>MAX TOKENS: {localConfig.maxTokens}</label>
        <input
          type="number"
          value={localConfig.maxTokens}
          onChange={(e) => updateConfig('maxTokens', parseInt(e.target.value))}
          style={styles.input}
        />
      </div>

      <div style={styles.actions}>
        <button onClick={handleSave} className="mosh-btn mosh-btn-primary">
          SAVE CONFIGURATION
        </button>
        <button onClick={handleTest} disabled={testing} className="mosh-btn mosh-btn-cyan">
          {testing ? 'TESTING LINK...' : 'TEST CONNECTION'}
        </button>
      </div>

      {testResult && (
        <div
          style={{
            ...styles.testResult,
            backgroundColor: testResult.includes('Connected') || testResult.includes('saved')
              ? 'rgba(16, 232, 133, 0.15)'
              : 'rgba(255, 42, 42, 0.15)',
            borderColor: testResult.includes('Connected') || testResult.includes('saved')
              ? 'var(--mosh-green)'
              : 'var(--mosh-red)',
            color: testResult.includes('Connected') || testResult.includes('saved')
              ? 'var(--mosh-green)'
              : 'var(--mosh-red)',
          }}
        >
          {testResult}
        </div>
      )}

      {/* Google Drive OAuth 2.0 Uplink */}
      <div style={styles.driveSection}>
        <div style={styles.driveHeader}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="mosh-tag mosh-tag-cyan">GDRIVE OAUTH 2.0</span>
            <span style={styles.driveTitle}>CLOUD DOSSIER &amp; SAVE SYNC</span>
          </div>
          <span
            className={`mosh-tag ${
              gdrive.connected
                ? 'mosh-tag-green'
                : gdrive.configured
                ? 'mosh-tag-muted'
                : 'mosh-tag-yellow'
            }`}
          >
            {gdrive.connected ? 'CONNECTED' : gdrive.configured ? 'READY' : 'NOT CONFIGURED'}
          </span>
        </div>

        <p style={styles.hint}>
          Scope: <code>drive.file</code> (least-privilege — accesses only PDFs you pick and saves created by Mothership GM). Tokens stay in memory only.
        </p>

        {gdrive.connected && (
          <div style={styles.driveConnectedRow}>
            <span className="mosh-led-green mosh-led-blink" />
            <span style={{ fontSize: '11px', color: 'var(--mosh-green)' }}>
              Signed in as {gdrive.userProfile?.emailAddress || gdrive.userProfile?.displayName || 'Google User'} ({gdrive.cloudSaves.length} cloud saves)
            </span>
          </div>
        )}

        {gdrive.error && (
          <div style={{ ...styles.testResult, borderColor: 'var(--mosh-red)', color: 'var(--mosh-red)', backgroundColor: 'rgba(255, 42, 42, 0.12)' }}>
            {gdrive.error}
          </div>
        )}

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {gdrive.connected ? (
            <>
              <button
                type="button"
                disabled={gdrive.syncing}
                onClick={() => gdrive.refreshCloudSaves()}
                className="mosh-btn mosh-btn-cyan"
                style={{ padding: '6px 12px', fontSize: '11px' }}
              >
                {gdrive.syncing ? 'SYNCING...' : 'REFRESH SAVES'}
              </button>
              <button
                type="button"
                disabled={gdrive.busy}
                onClick={() => gdrive.disconnect()}
                className="mosh-btn mosh-btn-danger"
                style={{ padding: '6px 12px', fontSize: '11px' }}
              >
                DISCONNECT &amp; REVOKE
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={!gdrive.configured || gdrive.busy}
              onClick={() => gdrive.connect('select_account')}
              className="mosh-btn mosh-btn-cyan"
              style={{ padding: '6px 12px', fontSize: '11px' }}
            >
              {gdrive.busy ? 'AUTHORIZING...' : 'CONNECT GOOGLE DRIVE'}
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowDriveOverride(!showDriveOverride)}
            className="mosh-btn"
            style={{ padding: '6px 10px', fontSize: '10px', marginLeft: 'auto' }}
          >
            {showDriveOverride ? 'HIDE OVERRIDE' : 'SESSION OVERRIDE'}
          </button>
        </div>

        {showDriveOverride && (
          <div style={styles.overrideBox}>
            <span style={styles.hint}>
              Optional in-memory override (never persisted to localStorage). Normally set via <code>.env.local</code> or GitHub Secrets.
            </span>
            <input
              type="text"
              value={overrideClientId}
              onChange={(e) => setOverrideClientId(e.target.value)}
              placeholder="VITE_GOOGLE_CLIENT_ID (e.g. 123456789012-xxx.apps.googleusercontent.com)"
              style={styles.input}
            />
            <input
              type="text"
              value={overrideApiKey}
              onChange={(e) => setOverrideApiKey(e.target.value)}
              placeholder="VITE_GOOGLE_API_KEY (Picker API key)"
              style={styles.input}
            />
            <button
              type="button"
              onClick={handleApplyDriveOverride}
              className="mosh-btn mosh-btn-primary"
              style={{ padding: '6px 12px', fontSize: '10px', alignSelf: 'flex-start' }}
            >
              APPLY SESSION OVERRIDE
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: {
    padding: '20px',
    backgroundColor: 'var(--bg-hull)',
    border: '1px solid var(--border-medium)',
    color: 'var(--text-primary)',
    display: 'flex',
    flexDirection: 'column',
    gap: '14px',
    boxShadow: '0 12px 36px rgba(0, 0, 0, 0.6)',
    maxHeight: '90vh',
    overflowY: 'auto',
  },
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderBottom: '1px solid var(--border-subtle)',
    paddingBottom: '12px',
  },
  title: {
    fontFamily: 'var(--font-display)',
    fontSize: '15px',
    letterSpacing: '0.06em',
    color: 'var(--text-primary)',
  },
  available: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '8px 12px',
    backgroundColor: 'rgba(16, 232, 133, 0.1)',
    border: '1px solid var(--mosh-green)',
    fontSize: '11px',
    color: 'var(--mosh-green)',
  },
  field: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
  },
  label: {
    fontSize: '10px',
    fontWeight: 700,
    letterSpacing: '0.06em',
    color: 'var(--text-muted)',
  },
  input: {
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
    padding: '8px 10px',
    backgroundColor: 'var(--bg-inset)',
    border: '1px solid var(--border-bright)',
    color: 'var(--text-primary)',
    outline: 'none',
  },
  hint: {
    fontSize: '10px',
    color: 'var(--text-dim)',
  },
  slider: {
    width: '100%',
    accentColor: 'var(--mosh-yellow)',
  },
  actions: {
    display: 'flex',
    gap: '10px',
    marginTop: '8px',
  },
  testResult: {
    padding: '10px 12px',
    border: '1px solid transparent',
    fontSize: '12px',
    fontWeight: 600,
  },
  driveSection: {
    marginTop: '6px',
    paddingTop: '14px',
    borderTop: '1px solid var(--border-medium)',
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
  },
  driveHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  driveTitle: {
    fontSize: '11px',
    fontWeight: 700,
    letterSpacing: '0.06em',
    color: 'var(--text-primary)',
  },
  driveConnectedRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '6px 10px',
    backgroundColor: 'rgba(16, 232, 133, 0.08)',
    border: '1px solid var(--mosh-green)',
  },
  overrideBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    padding: '10px',
    backgroundColor: 'var(--bg-inset)',
    border: '1px solid var(--border-subtle)',
  },
};
