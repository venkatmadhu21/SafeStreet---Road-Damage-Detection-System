import React from "react";
import { Link } from "react-router-dom";

const steps = [
  {
    title: "Create your account",
    text: "Click 'Get Started' on the homepage and sign up to begin using the platform.",
    images: ["1-1.jpg", "gtst.jpg"],
  },
  {
    title: "Log in",
    text: "Click 'Login' on the homepage and enter your credentials to access your account.",
    images: ["lgna.png", "lgn.jpg"],
  },
  {
    title: "Upload a road photo",
    text: "From the dashboard, click the camera icon and upload an image of the road damage.",
    images: ["dshbrda.png", "cmrad.png"],
  },
  {
    title: "Analyze the road",
    text: "Click 'Analyze Road Condition'. The system checks that the image shows a road, then detects and classifies the damage.",
    images: ["anlz.png"],
  },
  {
    title: "Track your reports",
    text: "Open 'History' to see previously reported issues and follow their progress.",
    images: ["hstry.jpg"],
  },
  {
    title: "Get notified",
    text: "You are notified in real time when authorities update or resolve your report.",
    images: ["dshbrdn.png", "ntfcn1.jpg"],
  },
  {
    title: "Check report status",
    text: "The status bar shows how far along each report is.",
    images: ["stsbr.jpg"],
  },
  {
    title: "Contact support",
    text: "Need help or want to share feedback? Use 'Contact Us' to reach the support team.",
    images: ["cnt.jpg"],
  },
];

const Demo = () => (
  <main className="min-h-screen bg-gray-50 pt-28 pb-16 px-4 sm:px-6" style={{ color: "#111827" }}>
    <div className="max-w-4xl mx-auto">
      <header className="text-center mb-12">
        <h1 className="text-3xl sm:text-4xl font-bold text-gray-900">How Inspectify works</h1>
        <p className="mt-3" style={{ color: "#4b5563" }}>Report a road problem in a few simple steps.</p>
      </header>

      <ol className="space-y-6">
        {steps.map((step, i) => (
          <li key={step.title} className="bg-white rounded-xl border border-gray-200 p-5 sm:p-6">
            <div className="flex items-start gap-4">
              <span className="flex-shrink-0 w-9 h-9 rounded-full bg-green-600 text-white font-semibold flex items-center justify-center">
                {i + 1}
              </span>
              <div>
                <h2 className="text-lg font-semibold text-gray-900">{step.title}</h2>
                <p className="mt-1" style={{ color: "#4b5563" }}>{step.text}</p>
              </div>
            </div>
            <div className={`mt-5 grid gap-4 ${step.images.length > 1 ? "sm:grid-cols-2" : ""}`}>
              {step.images.map((src) => (
                <img
                  key={src}
                  src={`/${src}`}
                  alt={`${step.title} screenshot`}
                  loading="lazy"
                  className="w-full rounded-lg border border-gray-100 object-contain bg-gray-50 max-h-80"
                />
              ))}
            </div>
          </li>
        ))}
      </ol>

      <div className="text-center mt-12">
        <Link
          to="/signup"
          className="inline-block rounded-lg bg-green-600 px-6 py-3 font-medium text-white hover:bg-green-700 transition-colors"
        >
          Get started
        </Link>
      </div>
    </div>
  </main>
);

export default Demo;
