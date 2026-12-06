import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import StyledButton from "./StyledButton"; 

// The hero video is large, so it must never compete with the first paint. A small poster shows immediately and the
// video starts loading only once the page is idle - and not at all for people who asked for reduced motion or data
// saving, or who are on a slow connection (they simply keep the poster).
const shouldLoadVideo = () => {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false;
  const connection = navigator.connection;
  if (connection && (connection.saveData || /^(slow-2g|2g|3g)$/.test(connection.effectiveType || ''))) return false;
  return true;
};

const HeroVideo = () => {
  const [play, setPlay] = useState(false);

  useEffect(() => {
    if (!shouldLoadVideo()) return undefined;
    let cancelled = false;
    const start = () => {
      const idle = window.requestIdleCallback || ((cb) => setTimeout(cb, 800));
      idle(() => { if (!cancelled) setPlay(true); }, { timeout: 3000 }); // never later than 3s after load
    };
    if (document.readyState === 'complete') start();
    else window.addEventListener('load', start, { once: true });
    return () => {
      cancelled = true;
      window.removeEventListener('load', start);
    };
  }, []);

  return (
    <video
      autoPlay
      muted
      loop
      playsInline
      preload="none"
      poster="/hero-poster.webp"
      src={play ? '/heroo.mp4' : undefined}
      className="w-full max-w-[400px] max-h-[580px] rounded-lg shadow-xl object-cover"
    />
  );
};

const Hero = () => {
  const navigate = useNavigate();

  const handleDemoClick = () => {
    navigate('/demo');
  };

  return (
    <section
      className="py-20 px-6 md:px-12 lg:px-24 flex flex-col md:flex-row items-center justify-between bg-white"
      style={{ fontFamily: "'Rethink Sans', sans-serif" }}
    >
      {/* Left Side - Text */}
      <div className="md:w-1/2 space-y-6">
        <h1 className="text-4xl md:text-5xl font-bold text-green-900">
          <br />
        
          Smarter Roads Start with Smarter Inspections.
        </h1>
        <p className="text-lg text-gray-600">
          AI-driven damage detection and prioritization system to simplify road inspections and boost infrastructure safety.
        </p>
       
      <StyledButton onClick={handleDemoClick}>
        Start a demo
      </StyledButton>
      </div>

      {/* Right Side - Video */}
      <div className="pt-5 pl-45 md:w-1/2 mt-10 md:mt-0 flex justify-center">
        <HeroVideo />
      </div>
    </section>
  );
};



export default Hero;
