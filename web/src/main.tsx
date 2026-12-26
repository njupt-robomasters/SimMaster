import React from 'react';
import ReactDOM from 'react-dom/client';
import { claimSessionTab } from './app/SessionTab';
import './index.css';

await claimSessionTab();
const { App } = await import('./App');
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
