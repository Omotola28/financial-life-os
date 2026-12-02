import { redirect } from "next/navigation";
import QRCode from "qrcode";
import { isSetupComplete, readPendingSetup } from "@/lib/auth/setup";
import { totpUri } from "@/lib/auth/totp";
import { SetupFinishForm, SetupStartForm } from "../forms";

export const dynamic = "force-dynamic";

export default async function SetupPage({ searchParams }: { searchParams: Promise<{ step?: string }> }) {
  if (await isSetupComplete()) redirect("/login");
  const { step } = await searchParams;
  const pending = step === "2" ? await readPendingSetup() : null;

  if (pending) {
    const uri = totpUri(pending.totpSecret, pending.email);
    const qr = await QRCode.toDataURL(uri, { margin: 1, width: 220 });
    return (
      <div className="center-page">
        <div className="card auth-card">
          <h1>Set up your authenticator</h1>
          <p>Scan this with an authenticator app (1Password, Google Authenticator, Authy), then enter the 6-digit code.</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={qr} alt="QR code for your authenticator app" width={220} height={220} />
          <details style={{ margin: "0.75rem 0" }}>
            <summary>Can&apos;t scan? Enter the key manually</summary>
            <p>
              <code style={{ wordBreak: "break-all" }}>{pending.totpSecret}</code>
            </p>
          </details>
          <SetupFinishForm />
        </div>
      </div>
    );
  }

  return (
    <div className="center-page">
      <div className="card auth-card">
        <h1>First-time setup</h1>
        <p className="muted">This creates the only login for this app. After this, setup is closed.</p>
        <SetupStartForm />
      </div>
    </div>
  );
}
