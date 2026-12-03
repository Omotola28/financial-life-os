import Link from "next/link";
import { requireUser } from "@/lib/auth/session";
import { db } from "@/db";
import { reviewCount } from "@/server/transactions";
import { logoutAction } from "../(auth)/actions";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  await requireUser();
  const review = await reviewCount(db);
  return (
    <div className="shell">
      <nav className="nav" aria-label="Main">
        <div className="brand">Financial Life OS</div>
        <Link href="/">Overview</Link>
        <Link href="/accounts">Accounts</Link>
        <Link href="/transactions">Transactions</Link>
        <Link href="/transactions?review=needs">
          Review {review > 0 && <span className="badge">{review}</span>}
        </Link>
        <Link href="/import">Import</Link>
        <Link href="/connections">Connections</Link>
        <Link href="/settings">Settings</Link>
        <div className="spacer" />
        <form action={logoutAction}>
          <button type="submit" className="small secondary" style={{ color: "var(--ivory)", borderColor: "var(--sage)", marginLeft: "0.75rem" }}>
            Log out
          </button>
        </form>
      </nav>
      <main id="main">{children}</main>
    </div>
  );
}
