import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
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

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
