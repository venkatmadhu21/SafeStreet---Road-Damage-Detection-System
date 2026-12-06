import { useEffect, useState } from "react";
import { BACKEND_URL } from "../utils/apiConfig";

// Free/low-cost hosts (Hugging Face Spaces, Render, ...) put idle backends to sleep, and the first request can take
// a minute while the models load. Instead of a page that silently hangs, tell the user what is happening and keep
// checking until the server answers. Stays invisible when the server responds quickly.
const SHOW_AFTER_MS = 2500;
const RETRY_EVERY_MS = 3000;
const MAX_ATTEMPTS = 40; // ~2 minutes

const ServerStatus = () => {
  const [waking, setWaking] = useState(false);

  useEffect(() => {
    if (!BACKEND_URL) return undefined;
    let finished = false;
    let retryTimer;
    const controller = new AbortController();
    const showTimer = setTimeout(() => { if (!finished) setWaking(true); }, SHOW_AFTER_MS);

    const ping = async (attempt) => {
      try {
        const res = await fetch(`${BACKEND_URL}/health`, { signal: controller.signal, cache: "no-store" });
        if (res.ok) {
          finished = true;
          clearTimeout(showTimer);
          setWaking(false);
          return;
        }
      } catch {
        /* server still starting - try again */
      }
      if (!finished && attempt < MAX_ATTEMPTS) retryTimer = setTimeout(() => ping(attempt + 1), RETRY_EVERY_MS);
    };
    ping(0);

    return () => {
      finished = true;
      clearTimeout(showTimer);
      clearTimeout(retryTimer);
      controller.abort();
    };
  }, []);

  if (!waking) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex justify-center px-4">
      <div role="status" aria-live="polite" className="max-w-md rounded-full border border-amber-200 bg-amber-50 px-4 py-2 text-center text-sm text-amber-900 shadow-md">
        Waking up the server. The first load can take up to a minute, and this page will work as soon as it is ready.
      </div>
    </div>
  );
};

export default ServerStatus;
