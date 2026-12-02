"use client";

import { useActionState } from "react";
import { loginAction, setupStartAction, setupFinishAction, type FormState } from "./actions";

function Err({ state }: { state: FormState }) {
  return state?.error ? (
    <p className="error" role="alert">
      {state.error}
    </p>
  ) : null;
}

export function LoginForm() {
  const [state, action, pending] = useActionState(loginAction, undefined);
  return (
    <form action={action}>
      <div className="field">
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" autoComplete="username" required defaultValue={state?.email} key={state?.email} />
      </div>
      <div className="field">
        <label htmlFor="password">Password</label>
        <input id="password" name="password" type="password" autoComplete="current-password" required />
      </div>
      <div className="field">
        <label htmlFor="code">
          Authenticator code <span className="hint">6 digits</span>
        </label>
        <input id="code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" required />
      </div>
      <Err state={state} />
      <button type="submit" disabled={pending}>
        {pending ? "Checking…" : "Log in"}
      </button>
    </form>
  );
}

export function SetupStartForm() {
  const [state, action, pending] = useActionState(setupStartAction, undefined);
  return (
    <form action={action}>
      <div className="field">
        <label htmlFor="token">
          Setup token <span className="hint">the SETUP_TOKEN value you set in Vercel</span>
        </label>
        <input id="token" name="token" type="password" autoComplete="off" required />
      </div>
      <div className="field">
        <label htmlFor="email">Your email</label>
        <input id="email" name="email" type="email" autoComplete="username" required defaultValue={state?.email} key={state?.email} />
      </div>
      <div className="field">
        <label htmlFor="password">
          Password <span className="hint">12+ characters; use your password manager</span>
        </label>
        <input id="password" name="password" type="password" autoComplete="new-password" minLength={12} required />
      </div>
      <div className="field">
        <label htmlFor="confirm">Confirm password</label>
        <input id="confirm" name="confirm" type="password" autoComplete="new-password" minLength={12} required />
      </div>
      <Err state={state} />
      <button type="submit" disabled={pending}>
        Continue
      </button>
    </form>
  );
}

export function SetupFinishForm() {
  const [state, action, pending] = useActionState(setupFinishAction, undefined);
  return (
    <form action={action}>
      <div className="field">
        <label htmlFor="code">Code from your authenticator app</label>
        <input id="code" name="code" inputMode="numeric" autoComplete="one-time-code" required />
      </div>
      <Err state={state} />
      <button type="submit" disabled={pending}>
        Finish setup
      </button>
    </form>
  );
}
