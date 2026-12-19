import React from 'react';
import ReactDOM from 'react-dom/client';
import './mothership-theme.css';
import { App } from './App';
import { GDriveProvider } from './ui/gdrive-context';
import { RagProvider } from './ui/rag-context';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <GDriveProvider>
      <RagProvider>
        <App />
      </RagProvider>
    </GDriveProvider>
  </React.StrictMode>
);
