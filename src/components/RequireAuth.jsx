import { useEffect, useState } from "react";
import { Navigate } from "react-router-dom";
import { getSession, verifySession } from "../utils/auth";

// Route guard. role: "admin" -> admins only, "user" -> regular users only (admins are sent to /admin), undefined -> any signed-in user.
// The decision is made from the JWT synchronously (so a page reload never bounces an admin to /user),
// then confirmed with the server.
const RequireAuth = ({ role, children }) => {
  const [session, setSession] = useState(() => getSession());
  const [verified, setVerified] = useState(false);

  useEffect(() => {
    let alive = true;
    verifySession().then((s) => {
      if (!alive) return;
      setSession(s);
      setVerified(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (!session) return <Navigate to="/login" replace />;

  const wrongRole =
    (role === "admin" && !session.isAdmin) || (role === "user" && session.isAdmin);
  if (wrongRole) {
    return <Navigate to={session.isAdmin ? "/admin" : "/user"} replace />;
  }

  if (!verified) {
    return (
      <div className="min-h-screen flex items-center justify-center text-gray-500">
        Checking your session...
      </div>
    );
  }
  return children;
};

export default RequireAuth;
