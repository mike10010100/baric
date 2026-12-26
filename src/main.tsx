import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { loadBasemapStyle } from './map/basemap';
import './styles/app.css';

// Start fetching the OpenFreeMap basemap style in parallel with React boot (zero waterfall!)
const initialTheme = (() => {
  try {
    const saved =
      localStorage.getItem('baric:color-scheme') ??
      localStorage.getItem('oktas:color-scheme') ??
      localStorage.getItem('radome:color-scheme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore restricted storage
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
})();
void loadBasemapStyle(initialTheme);

// Register lightweight app-shell Service Worker in production builds for offline-ready PWA boot
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
      // Non-fatal if browser restricts service workers (e.g., private browsing)
    });
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
