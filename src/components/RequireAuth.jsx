import { useEffect, useState } from "react";
import { Navigate } from "react-router-dom";
import { getSession, verifySession } from "../utils/auth";

// Route guard.
//   role="admin" -> admins only, role="user" -> regular users only (admins go to /admin), no role -> any signed-in user.
// The decision is made synchronously from the signed JWT, so the page renders immediately (no spinner/flash and a
// reload never bounces an admin to /user). The server re-checks the token in the background; if it was revoked or
// the role changed, the user is redirected.
const RequireAuth = ({ role, children }) => {
  const [session, setSession] = useState(() => getSession());

  useEffect(() => {
    let alive = true;
    verifySession().then((s) => {
      if (alive) setSession(s);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (!session) return <Navigate to="/login" replace />;

  const wrongRole = (role === "admin" && !session.isAdmin) || (role === "user" && session.isAdmin);
  if (wrongRole) return <Navigate to={session.isAdmin ? "/admin" : "/user"} replace />;

  return children;
};

export default RequireAuth;
