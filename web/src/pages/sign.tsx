import { Link, useNavigate } from "react-router";
import { api, useTitle } from "../lib.ts";
import { Field, Form, Page, useMe } from "../ui.tsx";

export default function Sign({ mode }: { mode: "login" | "signup" }) {
  const go = useNavigate();
  const { refresh } = useMe();
  const up = mode === "signup";
  useTitle(up ? "Create an organiser account" : "Sign in");
  return (
    <Page className="slim">
      <h1>{up ? "Host your first event" : "Sign in"}</h1>
      <p>{up ? "Set up takes a few minutes. Guests never need an account, only organisers do." : "For organisers and door staff. Guests open their tickets from the link in their email."}</p>
      <Form key={mode} submit={up ? "Create account" : "Sign in"} busyLabel={up ? "Creating" : "Signing in"} onSubmit={async (f) => { await api("POST", `/auth/${mode}`, Object.fromEntries(f)); await refresh(); go(up ? "/studio/new" : "/studio"); }}>
        {up && <><Field name="organiser" label="Organisation" hint="Shown on your event pages" autoComplete="organization" /><Field name="name" label="Your name" autoComplete="name" /></>}
        <Field name="email" label="Email" type="email" autoComplete="username" />
        <Field name="password" label="Password" type="password" hint={up ? "At least 10 characters" : undefined} autoComplete={up ? "new-password" : "current-password"} />
      </Form>
      <p>{up ? <>Already have an account? <Link to="/login">Sign in</Link></> : <>New here? <Link to="/signup">Create an organiser account</Link></>}</p>
    </Page>
  );
}
