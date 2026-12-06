import { Component } from "react";

// Last line of defence: if a page throws while rendering, show a calm message with a way out
// instead of a blank white screen. (Network problems are handled separately by retries and ServerStatus.)
class ErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    console.error("Unhandled UI error:", error, info?.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="min-h-[60vh] flex items-center justify-center px-6 pt-24">
        <div className="max-w-md text-center">
          <h1 className="text-2xl font-semibold text-gray-900">Something went wrong</h1>
          <p className="mt-2 text-gray-600">This page hit an unexpected problem. Your data is safe.</p>
          <div className="mt-6 flex justify-center gap-3">
            <button
              onClick={() => window.location.reload()}
              className="rounded-lg bg-green-600 px-5 py-2.5 font-medium text-white hover:bg-green-700 transition-colors"
            >
              Reload page
            </button>
            <a href="/" className="rounded-lg border border-gray-300 px-5 py-2.5 font-medium text-gray-700 hover:bg-gray-50 transition-colors">
              Go home
            </a>
          </div>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
