export function App() {
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center gap-4 px-6 py-16">
      <div className="inline-flex w-fit items-center gap-2 rounded-full border border-zinc-800 bg-zinc-900 px-3 py-1 text-xs font-medium text-zinc-300">
        <span className="h-2 w-2 rounded-full bg-emerald-500" />
        Triage Console
      </div>
      <h1 className="text-3xl font-semibold tracking-tight text-zinc-50">
        Self-hosted incident response &amp; escalation
      </h1>
      <p className="text-sm leading-relaxed text-zinc-400">
        Web console skeleton initialized. Live incident timeline, routing rules, escalation paths,
        and simulator views will be connected to the Triage HTTP API and SSE stream.
      </p>
    </main>
  );
}
