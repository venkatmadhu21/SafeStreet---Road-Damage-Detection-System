// src/main.jsx
import React, { useState, useEffect } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import './index.css'
import 'leaflet/dist/leaflet.css';
import SimpleLoader from './components/SimpleLoader.jsx';
import { installAuthInterceptors } from "./utils/auth";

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

ReactDOM.createRoot(document.getElementById('root')).render(<Root />)
