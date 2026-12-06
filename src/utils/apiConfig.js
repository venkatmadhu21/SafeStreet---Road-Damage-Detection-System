// API Configuration Utility

// The backend URL comes only from the environment (VITE_BACKEND_URL) - there is no hardcoded/local fallback.
// Set it in .env for development and in the Vercel project settings for production.
const configuredBackend = import.meta.env.VITE_BACKEND_URL;
if (!configuredBackend) {
  console.error("VITE_BACKEND_URL is not set: API calls cannot reach the backend. Set it to your deployed backend URL.");
}
export const BACKEND_URL = (configuredBackend || "").replace(/\/+$/, "");

// Helper function to create full API URLs
export const getApiUrl = (endpoint) => {
  // Remove leading slash if present
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint.substring(1) : endpoint;
  return `${BACKEND_URL}/${cleanEndpoint}`;
};

// Helper for image URLs. Pass a width (240 / 480 / 800) for list and card views: the server resizes the image once,
// stores the small version in MongoDB and serves it from there, so lists don't download full-size photos.
export const getImageUrl = (imagePath, width) => {
  if (!imagePath) return '';
  // If the path already includes the backend URL, return it as is
  if (imagePath.startsWith('http')) return imagePath;
  // Records saved on Windows may contain backslashes; remove the leading slash if present
  const cleanPath = imagePath.split('\\').join('/').replace(/^\/+/, '');
  return `${BACKEND_URL}/${cleanPath}${width ? `?w=${width}` : ''}`;
};

// Helper for API endpoints
export const endpoints = {
  login: `${BACKEND_URL}/api/login`,
  signup: `${BACKEND_URL}/api/signup`,
  generateOtp: `${BACKEND_URL}/api/generate-otp`,
  verifyOtp: `${BACKEND_URL}/api/verify-otp`,
  verifyAuth: `${BACKEND_URL}/api/verify-auth`,
  feedback: `${BACKEND_URL}/api/feedback`,
  roadEntries: `${BACKEND_URL}/api/road-entries`,
  predict: `${BACKEND_URL}/predict`,
  analyzeDamage: `${BACKEND_URL}/analyze-damage`,
  saveCanvas: `${BACKEND_URL}/save-canvas`,
  reportStats: `${BACKEND_URL}/api/report-stats`,
  weeklyReports: `${BACKEND_URL}/api/weekly-reports`,
  damageDistribution: `${BACKEND_URL}/api/damage-distribution`,
  severityBreakdown: `${BACKEND_URL}/api/severity-breakdown`,
  recentReports: `${BACKEND_URL}/api/recent-reports`,
  roadStats: `${BACKEND_URL}/api/road-stats`,
  reviewImage: `${BACKEND_URL}/api/review-image-v2`,
  userNotification: `${BACKEND_URL}/api/user-notification`,
  feedbacks: `${BACKEND_URL}/api/feedbacks`
};

// Socket.io configuration
export const getSocketUrl = () => BACKEND_URL;

// Create a mock socket for development when backend is unavailable
export const createMockSocket = () => ({
  on: () => {},
  off: () => {},
  emit: () => {},
  connect: () => {},
  disconnect: () => {}
});

// Log the backend URL being used (for debugging)
console.log("Using backend URL:", BACKEND_URL);