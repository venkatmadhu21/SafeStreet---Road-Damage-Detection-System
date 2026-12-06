import { useState } from "react";
import Dashboard from "../components/Dashboard";
import { getSession } from "../utils/auth";

// Access control (login + user role) is enforced by <RequireAuth role="user"> in App.jsx.
const User = () => {
  const [username] = useState(() => getSession()?.name || "User");

  return (
    <div className="min-h-screen bg-gray-100">
      <div className="p-6">
        <h1 className="text-3xl font-bold text-gray-800">Welcome, {username}!</h1>
      </div>
      <Dashboard />
    </div>
  );
};

export default User;
