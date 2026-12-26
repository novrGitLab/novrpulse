import type { ReactNode } from 'react';

export default function WorkflowGuide({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="group rounded-xl border border-border bg-card">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-4 py-2 text-sm font-semibold text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        {title}
        <span aria-hidden="true" className="text-lg leading-none text-muted-foreground group-open:hidden">+</span>
        <span aria-hidden="true" className="hidden text-lg leading-none text-muted-foreground group-open:inline">−</span>
      </summary>
      <div className="space-y-3 border-t border-border px-4 py-3 text-sm leading-relaxed text-muted-foreground [&_strong]:text-foreground">
        {children}
      </div>
    </details>
  );
}
