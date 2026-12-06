// src/main.jsx
import React, { useState, useEffect } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import './index.css'
import 'leaflet/dist/leaflet.css';
import SimpleLoader from './components/SimpleLoader.jsx';
import { installAuthInterceptors } from "./utils/auth";
import { BACKEND_URL } from "./utils/apiConfig";

const Root = () => {
  const [loading, setLoading] = useState(() => !sessionStorage.getItem('splashShown'));

  useEffect(() => {
    if (!loading) return;
    // Brand splash: shown once per browser session, not on every reload
    const timer = setTimeout(() => {
      sessionStorage.setItem('splashShown', '1');
      setLoading(false);
    }, 800);

    return () => clearTimeout(timer);
  }, [loading]);

  return (
    <React.StrictMode>
      {loading ? <SimpleLoader /> : <App />}
    </React.StrictMode>
  );
};

installAuthInterceptors();

// One place for images that fail to load (for example a record whose file no longer exists):
// show a local placeholder instead of a broken-image icon, on every page, without an external service.
document.addEventListener(
  "error",
  (e) => {
    const el = e.target;
    if (
      el instanceof HTMLImageElement &&
      !el.dataset.fallbackApplied &&
      BACKEND_URL &&
      el.src.startsWith(BACKEND_URL)
    ) {
      el.dataset.fallbackApplied = "1";
      el.src = "/image-unavailable.svg";
    }
  },
  true
);

ReactDOM.createRoot(document.getElementById('root')).render(<Root />)
