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

// Each browser tab pins the login it started with (sessionStorage). localStorage only carries the most recent
// login to NEW tabs. This lets an admin tab and a user tab stay open side by side in the same browser without
// one login overwriting the other.
export const getToken = () => {
  let token = sessionStorage.getItem(TOKEN_KEY);
  if (!token) {
    token = localStorage.getItem(TOKEN_KEY);
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
  }
  return token;
};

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

export const saveSession = (data) => {
  sessionStorage.setItem(TOKEN_KEY, data.token);
  localStorage.setItem(TOKEN_KEY, data.token);
};

export const getUserId = () => getSession()?.userId || null;
export const getUserName = () => getSession()?.name || null;

export const clearSession = () => {
  lastVerified = { token: null, at: 0, result: null };
  sessionStorage.removeItem(TOKEN_KEY);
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
    const result = { ...session, role, isAdmin: role === "admin", name: data.name || session.name };
    lastVerified = { token: session.token, at: Date.now(), result };
    return result;
  } catch {
    return session;
  }
};

// Transient failures worth retrying (GET only): the host is waking up or briefly overloaded.
const TRANSIENT = new Set([502, 503, 504]);
const RETRIES = 2;
const RETRY_BASE_MS = 700; // waits 0.7s, then 1.4s
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Attach the token to every request aimed at our backend; drop the session on 401.
let installed = false;
export const installAuthInterceptors = () => {
  if (installed) return;
  installed = true;

  const isBackend = (url) => !!BACKEND_URL && typeof url === "string" && url.startsWith(BACKEND_URL);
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
    const method = String(init.method || (typeof input !== "string" && input?.method) || "GET").toUpperCase();
    const retryable = isBackend(url) && method === "GET"; // only safe, repeatable requests are retried
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await originalFetch(input, init);
      } catch (err) {
        if (!retryable || attempt >= RETRIES || init.signal?.aborted) throw err;
        await sleep(RETRY_BASE_MS * 2 ** attempt); // network blip or server waking up: wait, then try again
        continue;
      }
      if (retryable && TRANSIENT.has(res.status) && attempt < RETRIES) {
        await sleep(RETRY_BASE_MS * 2 ** attempt);
        continue;
      }
      break;
    }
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
    async (error) => {
      const config = error?.config;
      const status = error?.response?.status;
      const transient = !error?.response || TRANSIENT.has(status);
      if (config && String(config.method).toLowerCase() === "get" && transient && !axios.isCancel(error) && (config.__retries || 0) < RETRIES) {
        config.__retries = (config.__retries || 0) + 1;
        await sleep(RETRY_BASE_MS * 2 ** (config.__retries - 1));
        return axios(config);
      }
      if (status === 401) onUnauthorized(config?.url);
      return Promise.reject(error);
    }
  );
};
