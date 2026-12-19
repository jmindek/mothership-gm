import React, { useState, useRef } from 'react';
import { useRag } from './rag-context';
import { useGDrive } from './gdrive-context';
import { inferDefaultCategory } from '../rag/ingestion';
import {
  ALL_RAG_CATEGORIES,
  PLAYER_SAFE_CATEGORIES,
  RAG_CATEGORY_META,
  type RagDocCategory,
  type RagSearchResponse,
} from '../rag/types';

interface CodexPanelProps {
  onClose: () => void;
  onOpenConfig?: () => void;
  initialTab?: 'search' | 'library';
}

export function CodexPanel({ onClose, onOpenConfig, initialTab = 'search' }: CodexPanelProps) {
  const rag = useRag();
  const gdrive = useGDrive();

  const [tab, setTab] = useState<'search' | 'library'>(initialTab);
  const [query, setQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<RagDocCategory | 'all'>('all');
  const [searching, setSearching] = useState(false);
  const [searchResponse, setSearchResponse] = useState<RagSearchResponse | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [syncingDriveIndexes, setSyncingDriveIndexes] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const visibleCategories: readonly RagDocCategory[] = rag.gmMode
    ? ALL_RAG_CATEGORIES
    : PLAYER_SAFE_CATEGORIES;

  const handleSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!query.trim()) return;
    setSearching(true);
    setErrorMessage(null);
    try {
      const categories =
        selectedCategory === 'all' ? undefined : [selectedCategory];
      const res = await rag.search({
        query: query.trim(),
        topK: 10,
        categories,
        gmMode: rag.gmMode,
      });
      setSearchResponse(res);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Search failed.');
    } finally {
      setSearching(false);
    }
  };

  const handleLocalFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length === 0) return;

    setErrorMessage(null);
    setStatusMessage(null);

    let indexedCount = 0;
    let cachedCount = 0;
    const warnings: string[] = [];

    for (const file of files) {
      const lower = file.name.toLowerCase();
      const category = inferDefaultCategory(file.name);
      try {
        if (lower.endsWith('.pdf')) {
          const buffer = await file.arrayBuffer();
          const res = await rag.ingestPdf(buffer, {
            fileName: file.name,
            category,
            provider: 'local',
          });
          if (res.fromCache) cachedCount++;
          else indexedCount++;
          if (res.embeddingWarning) warnings.push(res.embeddingWarning);
        } else if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt')) {
          const text = await file.text();
          const res = await rag.ingestText(text, {
            fileName: file.name,
            category,
            provider: 'local',
          });
          if (res.fromCache) cachedCount++;
          else indexedCount++;
          if (res.embeddingWarning) warnings.push(res.embeddingWarning);
        } else {
          warnings.push(`Skipped unsupported file "${file.name}" (use PDF, MD, or TXT).`);
        }
      } catch (err) {
        setErrorMessage(
          `Failed to index "${file.name}": ${err instanceof Error ? err.message : 'Unknown error'}`,
        );
      }
    }

    const parts: string[] = [];
    if (indexedCount > 0) parts.push(`Indexed ${indexedCount} document${indexedCount > 1 ? 's' : ''}`);
    if (cachedCount > 0) parts.push(`${cachedCount} already cached`);
    if (warnings.length > 0) parts.push(warnings[0]);
    if (parts.length > 0) setStatusMessage(parts.join(' · '));
  };

  const handleImportFromGoogleDrive = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const downloaded = await gdrive.pickAndDownloadCodexFile();
      if (!downloaded) return;

      const category = inferDefaultCategory(downloaded.fileName);
      let res;
      if (downloaded.kind === 'pdf' && downloaded.buffer) {
        res = await rag.ingestPdf(downloaded.buffer, {
          fileName: downloaded.fileName,
          category,
          provider: 'gdrive',
          driveFileId: downloaded.fileId,
          modifiedTime: downloaded.modifiedTime,
        });
      } else if (downloaded.kind === 'text' && downloaded.text !== undefined) {
        res = await rag.ingestText(downloaded.text, {
          fileName: downloaded.fileName,
          category,
          provider: 'gdrive',
          driveFileId: downloaded.fileId,
          modifiedTime: downloaded.modifiedTime,
        });
      } else {
        return;
      }

      const modeLabel = res.embedded ? 'hybrid vector+BM25' : 'BM25 lexical';
      setStatusMessage(
        res.fromCache
          ? `"${res.doc.title}" already indexed in Codex (${res.doc.chunkCount} chunks).`
          : `Indexed "${res.doc.title}" (${res.doc.chunkCount} chunks, ${modeLabel}).${res.embeddingWarning ? ` ${res.embeddingWarning}` : ''}`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to import Codex file from Google Drive.');
    }
  };

  const handleSyncIndexesWithDrive = async () => {
    setSyncingDriveIndexes(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const cloudList = await gdrive.listCloudIndexes();
      const cloudBySha = new Map(cloudList.map((c) => [c.sha256, c]));
      const localBySha = new Map(rag.documents.map((d) => [d.sha256, d]));

      let uploaded = 0;
      let downloaded = 0;

      // Push local indexes missing from Drive (or newly embedded)
      for (const localDoc of rag.documents) {
        const cloud = cloudBySha.get(localDoc.sha256);
        const shouldUpload =
          !cloud ||
          (localDoc.embeddingModel && cloud.embeddingModel !== localDoc.embeddingModel);
        if (shouldUpload) {
          const bundle = await rag.exportDocBundle(localDoc.id);
          if (bundle) {
            const res = await gdrive.uploadCloudIndex(bundle, cloud?.fileId);
            if (res) uploaded++;
          }
        }
      }

      // Pull Drive indexes missing locally
      for (const cloudDoc of cloudList) {
        if (!localBySha.has(cloudDoc.sha256)) {
          const bundle = await gdrive.downloadCloudIndex(cloudDoc.fileId);
          if (bundle) {
            await rag.importDocBundle(bundle);
            downloaded++;
          }
        }
      }

      setStatusMessage(
        `Drive index sync complete: ${uploaded} uploaded, ${downloaded} restored from Mothership GM/indexes/.`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Drive index sync failed.');
    } finally {
      setSyncingDriveIndexes(false);
    }
  };

  const handleReembed = async (docId: string, title: string) => {
    setErrorMessage(null);
    setStatusMessage(null);
    const res = await rag.reembedDoc(docId);
    if (!res) return;
    if (res.embedded) {
      setStatusMessage(
        `Re-embedded "${title}" (${res.doc.chunkCount} chunks · ${res.doc.embeddingDimensions}-dim via ${res.doc.embeddingModel}).`,
      );
    } else if (res.embeddingWarning) {
      setErrorMessage(res.embeddingWarning);
    }
  };

  const formatBytes = (bytes: number) => {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  };

  return (
    <div style={styles.backdrop}>
      <div style={styles.modal}>
        {/* Top Header */}
        <div style={styles.header}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span className="mosh-tag mosh-tag-yellow">WARDEN CODEX // RAG</span>
            <span style={styles.headerMeta}>
              {rag.documents.length} BOOKS · {rag.storageEstimate?.chunkCount ?? 0} CHUNKS
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => {
                const next = !rag.gmMode;
                rag.setGmMode(next);
                if (!next && (selectedCategory === 'warden' || selectedCategory === 'module')) {
                  setSelectedCategory('all');
                }
                setSearchResponse(null);
              }}
              className={`mosh-btn ${rag.gmMode ? 'mosh-btn-danger' : 'mosh-btn-cyan'}`}
              style={{ padding: '4px 10px', fontSize: '10px' }}
              title={
                rag.gmMode
                  ? 'GM Mode active: searches Modules & Bestiaries. Click to re-enable Spoiler Shield.'
                  : 'Spoiler Shield active: restricts search to Player-Safe Rules & World Lore. Click to unlock GM search.'
              }
            >
              {rag.gmMode ? 'GM MODE UNLOCKED (SPOILERS ON)' : 'SPOILER SHIELD: PLAYER-SAFE'}
            </button>

            {onOpenConfig && (
              <button
                type="button"
                onClick={onOpenConfig}
                className="mosh-btn"
                style={{ padding: '4px 8px', fontSize: '10px' }}
                title="Configure oMLX / Embedding endpoint"
              >
                EMBED CONFIG
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              className="mosh-btn"
              style={{ padding: '4px 8px', fontSize: '10px' }}
            >
              [ CLOSE X ]
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div style={styles.tabBar}>
          <button
            type="button"
            onClick={() => setTab('search')}
            className={`mosh-btn ${tab === 'search' ? 'mosh-btn-primary' : ''}`}
            style={{ padding: '6px 14px', fontSize: '11px' }}
          >
            CODEX SEARCH
          </button>
          <button
            type="button"
            onClick={() => setTab('library')}
            className={`mosh-btn ${tab === 'library' ? 'mosh-btn-primary' : ''}`}
            style={{ padding: '6px 14px', fontSize: '11px' }}
          >
            PERSISTED LIBRARY ({rag.documents.length})
          </button>

          <div style={{ marginLeft: 'auto', fontSize: '10px', color: 'var(--text-dim)' }}>
            EMBED: {rag.config.embeddingModel || (rag.config.baseUrl.startsWith('/api/llm') ? 'AWS proxy default' : 'BM25 lexical (set oMLX model in Config)')}
          </div>
        </div>

        {/* Live Progress Banner */}
        {rag.ingestProgress && (
          <div style={styles.progressBanner}>
            <span className="mosh-tag mosh-tag-yellow">{rag.ingestProgress.stage.toUpperCase()}</span>
            <span style={{ fontSize: '11px', flex: 1 }}>{rag.ingestProgress.message}</span>
            {rag.ingestProgress.total > 1 && (
              <span style={{ fontSize: '11px', color: 'var(--mosh-yellow)', fontWeight: 700 }}>
                {Math.round((rag.ingestProgress.current / rag.ingestProgress.total) * 100)}%
              </span>
            )}
          </div>
        )}

        {statusMessage && (
          <div style={styles.statusBanner}>
            <span className="mosh-tag mosh-tag-green">CODEX</span>
            <span>{statusMessage}</span>
          </div>
        )}

        {errorMessage && (
          <div style={styles.errorBanner}>
            <span className="mosh-tag mosh-tag-red">ERROR</span>
            <span>{errorMessage}</span>
          </div>
        )}

        {/* Body */}
        <div style={styles.body}>
          {tab === 'search' ? (
            <div style={styles.searchPane}>
              <form onSubmit={handleSearch} style={styles.searchForm}>
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={
                    rag.gmMode
                      ? 'Search rules, world lore, monsters, rooms, stat blocks (e.g. "Carc weakness", "Greta Base", "hull repair")...'
                      : 'Search player-safe rules & world lore (e.g. "panic check", "ship repair", "stress relief")...'
                  }
                  style={styles.searchInput}
                  autoFocus
                />
                <button
                  type="submit"
                  disabled={searching || !query.trim()}
                  className="mosh-btn mosh-btn-primary"
                  style={{ padding: '8px 16px', fontSize: '11px' }}
                >
                  {searching ? 'QUERYING...' : 'SEARCH'}
                </button>
              </form>

              {/* Category Filter Chips */}
              <div style={styles.filterRow}>
                <button
                  type="button"
                  onClick={() => setSelectedCategory('all')}
                  className={`mosh-btn ${selectedCategory === 'all' ? 'mosh-btn-cyan' : ''}`}
                  style={{ padding: '3px 10px', fontSize: '10px' }}
                >
                  ALL ALLOWED
                </button>
                {ALL_RAG_CATEGORIES.map((cat) => {
                  const locked = !rag.gmMode && !visibleCategories.includes(cat);
                  return (
                    <button
                      key={cat}
                      type="button"
                      disabled={locked}
                      onClick={() => setSelectedCategory(cat)}
                      className={`mosh-btn ${selectedCategory === cat ? 'mosh-btn-cyan' : ''}`}
                      style={{
                        padding: '3px 10px',
                        fontSize: '10px',
                        opacity: locked ? 0.45 : 1,
                      }}
                      title={
                        locked
                          ? 'Locked by Spoiler Shield — unlock GM Mode above to search GM-only books'
                          : RAG_CATEGORY_META[cat].hint
                      }
                    >
                      {RAG_CATEGORY_META[cat].shortLabel}
                      {locked ? ' [LOCKED]' : ''}
                    </button>
                  );
                })}
              </div>

              {rag.documents.length === 0 ? (
                <div style={styles.emptyBox}>
                  <p style={{ color: 'var(--text-muted)', marginBottom: '8px' }}>
                    // CODEX VECTOR STORE EMPTY //
                  </p>
                  <p style={{ fontSize: '11px', color: 'var(--text-dim)', marginBottom: '12px' }}>
                    Switch to the Persisted Library tab to index your Mothership PDFs &amp; world notes
                    (e.g., Player&apos;s Survival Guide, Shipbreaker&apos;s Toolkit, Unconfirmed Contact Reports, modules).
                  </p>
                  <button
                    type="button"
                    onClick={() => setTab('library')}
                    className="mosh-btn mosh-btn-cyan"
                    style={{ padding: '6px 14px', fontSize: '11px' }}
                  >
                    OPEN PERSISTED LIBRARY &rarr;
                  </button>
                </div>
              ) : searchResponse ? (
                <div style={styles.resultsContainer}>
                  <div style={styles.resultsMetaBar}>
                    <span>
                      {searchResponse.results.length} MATCH{searchResponse.results.length === 1 ? '' : 'ES'} ·{' '}
                      {searchResponse.tookMs}ms
                    </span>
                    <span
                      className={`mosh-tag ${
                        searchResponse.mode === 'lexical' ? 'mosh-tag-yellow' : 'mosh-tag-green'
                      }`}
                      style={{ fontSize: '9px' }}
                    >
                      {searchResponse.mode === 'hybrid+rerank'
                        ? 'HYBRID + RERANK'
                        : searchResponse.mode === 'hybrid'
                        ? 'HYBRID (VECTOR + BM25)'
                        : 'LEXICAL (BM25)'}
                    </span>
                  </div>

                  {searchResponse.warning && (
                    <div style={{ fontSize: '11px', color: 'var(--mosh-amber)' }}>
                      Note: {searchResponse.warning}
                    </div>
                  )}

                  {searchResponse.results.length === 0 ? (
                    <div style={styles.emptyBox}>
                      No matching excerpts found in{' '}
                      {rag.gmMode ? 'the Codex library' : 'Player-Safe documents (unlock GM Mode to search Modules & Bestiaries)'}.
                    </div>
                  ) : (
                    <div style={styles.resultsList}>
                      {searchResponse.results.map((item) => (
                        <div key={item.chunk.id} style={styles.resultCard}>
                          <div style={styles.resultHeader}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                              <span
                                className={`mosh-tag ${
                                  RAG_CATEGORY_META[item.doc.category].gmOnly
                                    ? 'mosh-tag-red'
                                    : 'mosh-tag-cyan'
                                }`}
                                style={{ fontSize: '9px' }}
                              >
                                {RAG_CATEGORY_META[item.doc.category].shortLabel}
                              </span>
                              <span style={{ fontWeight: 700, fontSize: '12px', color: 'var(--text-primary)' }}>
                                {item.doc.title}
                              </span>
                              {item.chunk.page !== undefined && (
                                <span className="mosh-tag mosh-tag-muted" style={{ fontSize: '9px' }}>
                                  PAGE {item.chunk.page}
                                </span>
                              )}
                              {item.chunk.heading && (
                                <span style={{ fontSize: '10px', color: 'var(--mosh-yellow)' }}>
                                  // {item.chunk.heading}
                                </span>
                              )}
                            </div>

                            <span style={{ fontSize: '10px', color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                              {item.vectorScore !== undefined
                                ? `VEC ${(item.vectorScore * 100).toFixed(0)}%`
                                : `BM25 ${item.bm25Score.toFixed(1)}`}
                            </span>
                          </div>

                          <div style={styles.resultSnippet}>{item.chunk.text}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div style={styles.emptyBox}>
                  Enter a query above to run Hybrid Vector + BM25 search across your persisted Mothership Codex.
                </div>
              )}
            </div>
          ) : (
            /* LIBRARY TAB */
            <div style={styles.libraryPane}>
              <div style={styles.libraryActions}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,.md,.markdown,.txt"
                  multiple
                  onChange={handleLocalFilesSelected}
                  style={{ display: 'none' }}
                />

                <button
                  type="button"
                  disabled={rag.busy}
                  onClick={() => fileInputRef.current?.click()}
                  className="mosh-btn mosh-btn-primary"
                  style={{ padding: '8px 14px', fontSize: '11px' }}
                >
                  + ADD LOCAL PDF / MD / TXT
                </button>

                {gdrive.configured && (
                  <>
                    <button
                      type="button"
                      disabled={rag.busy || gdrive.busy}
                      onClick={handleImportFromGoogleDrive}
                      className="mosh-btn mosh-btn-cyan"
                      style={{ padding: '8px 14px', fontSize: '11px' }}
                    >
                      + IMPORT FROM GOOGLE DRIVE
                    </button>

                    <button
                      type="button"
                      disabled={rag.busy || syncingDriveIndexes || gdrive.busy}
                      onClick={handleSyncIndexesWithDrive}
                      className="mosh-btn"
                      style={{ padding: '8px 12px', fontSize: '11px' }}
                      title="Sync portable RAG indexes to/from Mothership GM/indexes/ in Google Drive"
                    >
                      {syncingDriveIndexes ? 'SYNCING INDEXES...' : 'SYNC INDEXES ↔ GDRIVE'}
                    </button>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginLeft: 'auto' }}>
                      <span style={{ fontSize: '10px', color: 'var(--text-dim)' }}>PICKER:</span>
                      <button
                        type="button"
                        onClick={() => gdrive.setPickerViewMode('list')}
                        className={`mosh-btn ${gdrive.pickerPrefs.viewMode === 'list' ? 'mosh-btn-cyan' : ''}`}
                        style={{ padding: '4px 8px', fontSize: '10px' }}
                        title="Open Google Drive Picker in List view (persisted)"
                      >
                        LIST
                      </button>
                      <button
                        type="button"
                        onClick={() => gdrive.setPickerViewMode('grid')}
                        className={`mosh-btn ${gdrive.pickerPrefs.viewMode === 'grid' ? 'mosh-btn-cyan' : ''}`}
                        style={{ padding: '4px 8px', fontSize: '10px' }}
                        title="Open Google Drive Picker in Grid view (persisted)"
                      >
                        GRID
                      </button>
                      {gdrive.pickerPrefs.lastFolderId && (
                        <button
                          type="button"
                          onClick={gdrive.clearLastPickerFolder}
                          className="mosh-btn"
                          style={{ padding: '4px 8px', fontSize: '10px', color: 'var(--text-muted)' }}
                          title="Reset remembered Google Drive folder"
                        >
                          RESET FOLDER
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>

              <div style={styles.categoryLegend}>
                <span>
                  <strong style={{ color: 'var(--mosh-cyan)' }}>PLAYER-SAFE:</strong> RULES &amp; WORLD
                </span>
                <span>
                  <strong style={{ color: 'var(--mosh-red)' }}>SPOILER-SHIELDED (GM):</strong> WARDEN &amp; MODULE
                </span>
              </div>

              {rag.documents.length === 0 ? (
                <div style={styles.emptyBox}>
                  No books indexed yet. Add your Mothership rulebooks, bestiaries, world notes, and modules above—they persist locally in IndexedDB (bounded only by disk space).
                </div>
              ) : (
                <div style={styles.docList}>
                  {rag.documents.map((doc) => {
                    const needsEmbed =
                      !doc.embeddingDimensions ||
                      (Boolean(rag.config.embeddingModel.trim()) &&
                        doc.embeddingModel !== rag.config.embeddingModel.trim());

                    return (
                      <div key={doc.id} style={styles.docCard}>
                        <div style={styles.docCardTop}>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                              <span style={{ fontWeight: 700, fontSize: '12px', color: 'var(--text-primary)' }}>
                                {doc.title}
                              </span>
                              <span className="mosh-tag mosh-tag-muted" style={{ fontSize: '9px' }}>
                                {doc.provider === 'gdrive' ? 'GDRIVE' : 'LOCAL'}
                              </span>
                              {doc.embeddingDimensions ? (
                                <span className="mosh-tag mosh-tag-green" style={{ fontSize: '9px' }}>
                                  {doc.embeddingDimensions}D · {doc.embeddingModel || 'EMBEDDED'}
                                </span>
                              ) : (
                                <span className="mosh-tag mosh-tag-yellow" style={{ fontSize: '9px' }}>
                                  BM25 ONLY
                                </span>
                              )}
                            </div>

                            <div style={{ fontSize: '10px', color: 'var(--text-dim)' }}>
                              {doc.fileName} · {doc.pageCount}p · {doc.chunkCount} chunks ·{' '}
                              {formatBytes(doc.sizeBytes)} · sha256:{doc.sha256.slice(0, 10)}
                            </div>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                            <select
                              value={doc.category}
                              onChange={(e) => rag.updateCategory(doc.id, e.target.value as RagDocCategory)}
                              style={styles.categorySelect}
                              title="Change Codex visibility category"
                            >
                              {ALL_RAG_CATEGORIES.map((c) => (
                                <option key={c} value={c}>
                                  {RAG_CATEGORY_META[c].shortLabel} ({RAG_CATEGORY_META[c].gmOnly ? 'GM' : 'SAFE'})
                                </option>
                              ))}
                            </select>

                            {needsEmbed && (
                              <button
                                type="button"
                                disabled={rag.busy}
                                onClick={() => handleReembed(doc.id, doc.title)}
                                className="mosh-btn mosh-btn-cyan"
                                style={{ padding: '4px 8px', fontSize: '10px' }}
                                title="Generate embeddings for this book with your configured oMLX/API model"
                              >
                                EMBED
                              </button>
                            )}

                            <button
                              type="button"
                              disabled={rag.busy}
                              onClick={() => {
                                if (window.confirm(`Remove "${doc.title}" from the local Codex Vector Store?`)) {
                                  void rag.deleteDoc(doc.id);
                                }
                              }}
                              className="mosh-btn mosh-btn-danger"
                              style={{ padding: '4px 8px', fontSize: '10px' }}
                            >
                              DELETE
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Storage Telemetry Footer */}
              {rag.storageEstimate && (
                <div style={styles.storageFooter}>
                  <span>
                    INDEXEDDB VECTOR STORE: ~{formatBytes(rag.storageEstimate.estimatedBytes)} across{' '}
                    {rag.storageEstimate.documentCount} docs ({rag.storageEstimate.chunkCount} chunks)
                  </span>
                  {rag.storageEstimate.browserQuotaBytes && (
                    <span>
                      DISK QUOTA: {formatBytes(rag.storageEstimate.browserUsageBytes || 0)} /{' '}
                      {formatBytes(rag.storageEstimate.browserQuotaBytes)}
                      {rag.storageEstimate.persisted ? ' (PERSISTENT)' : ''}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  backdrop: {
    position: 'fixed',
    inset: 0,
    backgroundColor: 'rgba(0, 0, 0, 0.84)',
    backdropFilter: 'blur(3px)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 900,
    padding: '20px',
  },
  modal: {
    width: '100%',
    maxWidth: '940px',
    maxHeight: '90vh',
    backgroundColor: 'var(--bg-hull)',
    border: '1px solid var(--border-medium)',
    borderTop: '3px solid var(--mosh-yellow)',
    display: 'flex',
    flexDirection: 'column',
    boxShadow: '0 16px 48px rgba(0, 0, 0, 0.75)',
  },
  header: {
    padding: '12px 16px',
    backgroundColor: 'var(--bg-console)',
    borderBottom: '1px solid var(--border-subtle)',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: '12px',
    flexWrap: 'wrap',
  },
  headerMeta: {
    fontSize: '11px',
    color: 'var(--text-muted)',
    fontWeight: 700,
    letterSpacing: '0.06em',
  },
  tabBar: {
    padding: '10px 16px',
    borderBottom: '1px solid var(--border-subtle)',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
    backgroundColor: 'var(--bg-hull)',
  },
  progressBanner: {
    padding: '8px 16px',
    backgroundColor: 'rgba(255, 230, 0, 0.08)',
    borderBottom: '1px solid var(--mosh-yellow)',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
  },
  statusBanner: {
    padding: '8px 16px',
    backgroundColor: 'rgba(16, 232, 133, 0.08)',
    borderBottom: '1px solid var(--mosh-green)',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    fontSize: '11px',
    color: 'var(--mosh-green)',
  },
  errorBanner: {
    padding: '8px 16px',
    backgroundColor: 'rgba(255, 42, 42, 0.14)',
    borderBottom: '1px solid var(--mosh-red)',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    fontSize: '11px',
    color: 'var(--mosh-red)',
  },
  body: {
    padding: '16px',
    overflowY: 'auto',
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
  },
  searchPane: {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
  },
  searchForm: {
    display: 'flex',
    gap: '8px',
  },
  searchInput: {
    flex: 1,
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
    padding: '9px 12px',
    backgroundColor: 'var(--bg-inset)',
    border: '1px solid var(--border-bright)',
    color: 'var(--text-primary)',
    outline: 'none',
  },
  filterRow: {
    display: 'flex',
    gap: '6px',
    flexWrap: 'wrap',
  },
  resultsContainer: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
  },
  resultsMetaBar: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    fontSize: '10px',
    color: 'var(--text-muted)',
    fontWeight: 700,
    letterSpacing: '0.06em',
  },
  resultsList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
  },
  resultCard: {
    backgroundColor: 'var(--bg-card)',
    border: '1px solid var(--border-subtle)',
    padding: '12px',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  resultHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
    borderBottom: '1px solid var(--border-subtle)',
    paddingBottom: '6px',
  },
  resultSnippet: {
    fontSize: '12px',
    color: 'var(--text-primary)',
    whiteSpace: 'pre-wrap',
    lineHeight: 1.55,
  },
  libraryPane: {
    display: 'flex',
    flexDirection: 'column',
    gap: '14px',
  },
  libraryActions: {
    display: 'flex',
    gap: '8px',
    flexWrap: 'wrap',
  },
  categoryLegend: {
    display: 'flex',
    gap: '16px',
    flexWrap: 'wrap',
    fontSize: '10px',
    color: 'var(--text-muted)',
    backgroundColor: 'var(--bg-inset)',
    padding: '8px 12px',
    border: '1px solid var(--border-subtle)',
  },
  docList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  docCard: {
    backgroundColor: 'var(--bg-card)',
    border: '1px solid var(--border-subtle)',
    padding: '10px 12px',
  },
  docCardTop: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: '12px',
    flexWrap: 'wrap',
  },
  categorySelect: {
    fontFamily: 'var(--font-mono)',
    fontSize: '10px',
    padding: '4px 8px',
    backgroundColor: 'var(--bg-inset)',
    border: '1px solid var(--border-medium)',
    color: 'var(--text-primary)',
    outline: 'none',
  },
  emptyBox: {
    padding: '28px 16px',
    textAlign: 'center',
    backgroundColor: 'var(--bg-inset)',
    border: '1px dashed var(--border-subtle)',
    fontSize: '12px',
    color: 'var(--text-muted)',
  },
  storageFooter: {
    display: 'flex',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: '8px',
    paddingTop: '10px',
    borderTop: '1px solid var(--border-subtle)',
    fontSize: '10px',
    color: 'var(--text-dim)',
  },
};
