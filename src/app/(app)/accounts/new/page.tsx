import { NewAccountForm } from "../forms";

export default function NewAccountPage() {
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Add account</h1>
          <p className="muted">Choosing a provider fills in sensible defaults. You can change them.</p>
        </div>
      </div>
      <div className="card" style={{ maxWidth: 720 }}>
        <NewAccountForm />
      </div>
    </>
  );
}
