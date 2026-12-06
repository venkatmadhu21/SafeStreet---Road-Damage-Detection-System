// JWT session helpers. The signed token is the single source of truth for who the user is and their role.
import axios from "axios";
import { BACKEND_URL } from "./apiConfig";

const TOKEN_KEY = "roadVisionToken";
const LEGACY_KEYS = [
  "roadVisionUserId",
  "roadVisionUserName",
  "roadVisionUserType",
  "roadVisionIsAdmin",
  "user",
];

const decode = (token) => {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(decodeURIComponent(escape(atob(payload))));
  } catch {
    return null;
  }
};

export const getToken = () => localStorage.getItem(TOKEN_KEY);

// Returns { token, userId, name, role, isAdmin } or null when logged out / expired.
export const getSession = () => {
  const token = getToken();
  if (!token) return null;
  const claims = decode(token);
  if (!claims || (claims.exp && claims.exp * 1000 < Date.now())) {
    clearSession();
    return null;
  }
  return {
    token,
    userId: claims.uid,
    name: claims.name,
    role: claims.role,
    isAdmin: claims.role === "admin",
  };
};

export const isAdminSession = () => !!getSession()?.isAdmin;

// Keep the legacy localStorage keys in sync so existing components keep working.
const syncLegacyKeys = ({ userId, name, userType }) => {
  localStorage.setItem("roadVisionUserId", userId);
  localStorage.setItem("roadVisionUserName", name || "");
  localStorage.setItem("roadVisionUserType", userType);
  localStorage.setItem("roadVisionIsAdmin", userType === "admin" ? "true" : "false");
};

export const saveSession = (data) => {
  localStorage.setItem(TOKEN_KEY, data.token);
  syncLegacyKeys({
    userId: data.userId,
    name: data.name,
    userType: data.isAdmin || data.userType === "admin" ? "admin" : "user",
  });
};

export const clearSession = () => {
  lastVerified = { token: null, at: 0, result: null };
  localStorage.removeItem(TOKEN_KEY);
  LEGACY_KEYS.forEach((k) => localStorage.removeItem(k));
};

// Ask the server to validate the token (and re-check the role in the database).
// Resolves to the server's user info, null if the token is rejected, or the local
// session if the server is unreachable (so a network blip doesn't log people out).
let lastVerified = { token: null, at: 0, result: null };
export const verifySession = async () => {
  const session = getSession();
  if (!session) return null;
  // Re-use a recent successful check (route changes shouldn't each hit the server)
  if (lastVerified.token === session.token && Date.now() - lastVerified.at < 30000 && lastVerified.result) {
    return lastVerified.result;
  }
  try {
    const res = await fetch(`${BACKEND_URL}/api/verify-auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    if (res.status === 401) {
      clearSession();
      return null;
    }
    if (!res.ok) return session;
    const data = await res.json();
    if (!data.authenticated) {
      clearSession();
      return null;
    }
    const role = data.isAdmin ? "admin" : "user";
    syncLegacyKeys({ userId: data.userId || session.userId, name: data.name, userType: role });
    const result = { ...session, role, isAdmin: role === "admin", name: data.name || session.name };
    lastVerified = { token: session.token, at: Date.now(), result };
    return result;
  } catch {
    return session;
  }
};

// Attach the token to every request aimed at our backend; drop the session on 401.
let installed = false;
export const installAuthInterceptors = () => {
  if (installed) return;
  installed = true;

  const isBackend = (url) => typeof url === "string" && url.startsWith(BACKEND_URL);
  const onUnauthorized = (url) => {
    if (getToken() && !String(url).includes("/api/login")) {
      clearSession();
      if (window.location.pathname !== "/login") window.location.assign("/login");
    }
  };

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url;
    const token = getToken();
    if (token && isBackend(url)) {
      const headers = new Headers(init.headers || (typeof input !== "string" ? input.headers : undefined));
      if (!headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
      init = { ...init, headers };
    }
    const res = await originalFetch(input, init);
    if (res.status === 401 && isBackend(url)) onUnauthorized(url);
    return res;
  };

  axios.interceptors.request.use((config) => {
    const token = getToken();
    const url = config.baseURL ? config.baseURL + config.url : config.url;
    if (token && isBackend(url)) config.headers.Authorization = `Bearer ${token}`;
    return config;
  });
  axios.interceptors.response.use(
    (r) => r,
    (error) => {
      if (error?.response?.status === 401) onUnauthorized(error.config?.url);
      return Promise.reject(error);
    }
  );
};
