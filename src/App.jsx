// Import necessary React and routing libraries
import React, { useEffect, lazy, Suspense } from "react";                          // Core React library with useEffect hook for side effects
import { BrowserRouter as Router, Routes, Route, useLocation } from "react-router-dom"; // React Router for navigation
import { ToastContainer, toast } from "react-toastify";            // Toast notifications library
import "react-toastify/dist/ReactToastify.css";                    // Styles for toast notifications

// Import all page components
import Navbar from './components/Navbar';                          // Navigation bar component
import Hero from './components/Hero';                              // Hero section for landing page
import Features from './components/Features';                      // Features showcase component
import Testimonials from './components/Testimonials';              // User testimonials component
import Footer from './components/Footer';                          // Footer component
import RequireAuth from "./components/RequireAuth";
import ErrorBoundary from "./components/ErrorBoundary";
import ServerStatus from "./components/ServerStatus";
import { getSession } from "./utils/auth";
import 'leaflet/dist/leaflet.css';                                 // CSS for Leaflet maps
import { BACKEND_URL } from "./utils/apiConfig";


// Route-level code splitting: each page is downloaded only when it is visited
const Demo = lazy(() => import('./pages/Demo'));
const Admin = lazy(() => import('./pages/Admin'));
const ViewFeed = lazy(() => import('./pages/ViewFeed'));
const SignupPage = lazy(() => import('./pages/SignupPage'));
const LoginPage = lazy(() => import('./pages/LoginPage'));
const AboutUs = lazy(() => import('./pages/AboutUs'));
const AuthorityPage = lazy(() => import('./pages/AuthorityPage'));
const Upload = lazy(() => import('./pages/Upload'));
const User = lazy(() => import('./pages/user'));
const Contact = lazy(() => import('./pages/Contact'));
const Report = lazy(() => import('./pages/Report'));
const MapView = lazy(() => import('./pages/MapView'));


// HomePage component combines multiple components to create the landing page
const HomePage = () => (
  <>
    <Hero />                                                     
    <Features />  
    <Testimonials />                                                 
    <Footer />                                                     
  </>
);

// Authenticated socket for admin toasts. Only connects for a logged-in admin (the server drops unauthenticated
// sockets after 30s, so an anonymous global socket would just reconnect in a loop).
const AdminNotifier = () => {
  const { pathname } = useLocation();
  useEffect(() => {
    const session = getSession();
    if (!session?.isAdmin) return undefined;
    let socket;
    let cancelled = false;
    // Loaded on demand: regular visitors never download the realtime library.
    import("socket.io-client").then(({ io }) => {
      if (cancelled) return;
      socket = io(`${BACKEND_URL}`, { transports: ["websocket", "polling"] });
      socket.on("connect", () => socket.emit("authenticate", session.token));
      socket.on("admin-notification", (data) => {
        toast.info(`New image uploaded: ${data.imagePath}`, { icon: "🚧" });
      });
    });
    return () => {
      cancelled = true;
      if (socket) {
        socket.off("admin-notification");
        socket.disconnect();
      }
    };
  }, [pathname]); // re-evaluated after login/logout navigations
  return null;
};

// Slim bar shown while a route's code is downloading (the page itself stays put - no layout jump)
const RouteLoader = () => (
  <div className="fixed inset-x-0 top-0 z-[55] h-0.5 overflow-hidden bg-green-100" role="progressbar" aria-label="Loading page">
    <div className="h-full w-full bg-green-600 route-loader-bar" />
  </div>
);

// Main App component that sets up routing and global notifications
const App = () => {
  return (
    <Router>
      <AdminNotifier />
      <ServerStatus />
      <div className="bg-white text-gray-900">
      <Navbar />
      <ErrorBoundary>
      <Suspense fallback={<RouteLoader />}>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/about" element={<AboutUs />} />
        <Route path="/signup" element={<SignupPage />} />
        <Route path="/user" element={<RequireAuth role="user"><User /></RequireAuth>} />
        <Route path="/contact" element={<Contact />} />
        <Route path="/upload" element={<RequireAuth><Upload /></RequireAuth>} />
        <Route path="/authority" element={<RequireAuth role="admin"><AuthorityPage /></RequireAuth>} />
        <Route path="/report" element={<RequireAuth role="admin"><Report /></RequireAuth>} />
        <Route path="/admin" element={<RequireAuth role="admin"><Admin /></RequireAuth>} />
        <Route path="/view" element={<RequireAuth role="admin"><ViewFeed /></RequireAuth>} />
        <Route path="/map" element={<RequireAuth role="admin"><MapView /></RequireAuth>} />
        <Route path="/demo" element={<Demo />} />
      </Routes>
      </Suspense>
      </ErrorBoundary>

      {/* ToastContainer for displaying notifications */}
      <ToastContainer 
        position="bottom-right"
        autoClose={5000}
        theme="colored"
      />
      </div>
    </Router>
  );
};

export default App;
