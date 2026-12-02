import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/session";
import { isSetupComplete } from "@/lib/auth/setup";
import { LoginForm } from "../forms";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  if (!(await isSetupComplete())) redirect("/setup");
  if (await getSessionUser()) redirect("/");
  return (
    <div className="center-page">
      <div className="card auth-card">
        <h1>Financial Life OS</h1>
        <p className="muted">Private. Log in to continue.</p>
        <LoginForm />
      </div>
    </div>
  );
}
