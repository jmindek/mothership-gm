import React from 'react';
import ReactDOM from 'react-dom/client';
import './mothership-theme.css';
import { App } from './App';
import { GDriveProvider } from './ui/gdrive-context';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <GDriveProvider>
      <App />
    </GDriveProvider>
  </React.StrictMode>
);
