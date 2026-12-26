'use client';
import Link from 'next/link';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/hooks/useAuth';
import api from '@/lib/api';
import { Button, EmptyState, Input, PageHeader } from '@/components/ui';
import WorkflowGuide from '@/components/pulse/WorkflowGuide';

type Row = {
  id: string; title: string; hasDraft?: boolean; articleApprovedAt?: string | null;
  isCybersecurity?: boolean | null; isThreatIntel?: boolean | null; cyberRegion?: 'NG' | 'AF' | 'GLOBAL' | null;
  source?: string | null; sourceUrl?: string | null;
  createdAt?: string; publishedAt?: string | null;
};
export default function Articles() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [lane, setLane] = useState<'incoming' | 'ready'>('incoming');
  const [term, setTerm] = useState('');
  const [search, setSearch] = useState('');
  const [pages, setPages] = useState<string[]>(['']);
  const [regions, setRegions] = useState<Record<string, 'NG' | 'AF' | 'GLOBAL'>>({});
  const [threatIntel, setThreatIntel] = useState<Record<string, boolean>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const after = pages.at(-1);
  const { data, isPending, isError, isFetching, refetch } = useQuery<{ items: Row[]; next: string | null }>({
    queryKey: ['article-queue', lane, search, after],
    queryFn: () => api(lane === 'incoming' ? '/articles/incoming' : '/articles', {
      query: { ...(search && { search }), ...(after && { after }) },
    }),
  });
  const canTriage = user?.role === 'ADMIN' || user?.role === 'SENDER';
  async function triage(row: Row, decision: 'cyber' | 'dismiss') {
    setBusyId(row.id);
    setActionError('');
    try {
      await api('/articles/incoming/' + row.id, {
        method: 'PATCH',
        body: {
          decision,
          ...(decision === 'cyber' && {
            region: regions[row.id] || row.cyberRegion,
            isThreatIntel: threatIntel[row.id] ?? row.isThreatIntel ?? false,
          }),
        },
      });
      await queryClient.invalidateQueries({ queryKey: ['article-queue'] });
      await queryClient.invalidateQueries({ queryKey: ['pulse-events'] });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Review could not be saved.');
    } finally {
      setBusyId(null);
    }
  }
  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 sm:p-8">
      <PageHeader
        title="Article review"
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={() => refetch()} disabled={isFetching}>
              {isFetching ? 'Refreshing…' : 'Refresh'}
            </Button>
            <Link className="btn-secondary" href="/pulse">Newsroom</Link>
            <Link className="btn-secondary" href="/pulse/build">Build today&apos;s edition</Link>
            {user?.role === 'ADMIN' && (
              <Link className="btn-secondary" href="/articles/rejected">Rejected stories</Link>
            )}
          </>
        }
        description="Screen new stories and prepare cybersecurity articles for the Pulse website."
      />
      <WorkflowGuide title="How to use Article review">
        <ol className="list-decimal space-y-2 pl-5">
          <li><strong>Screen in Incoming stories.</strong> Open the publisher report and check that cybersecurity is central to the story. Choose the region based on what the report covers, and check Threat intel for actionable reporting such as exploited vulnerabilities, active campaigns or indicators of compromise.</li>
          <li><strong>Record your decision.</strong> Confirm cybersecurity moves the story to Ready for article. Dismiss removes an unsuitable story from the queue. A story needs a publication date that has already passed and a region before you can confirm it.</li>
          <li><strong>Edit in Ready for article.</strong> Open a headline and select Prepare draft if needed. Check the draft against the publisher report, verify names and figures, and save your edits. An administrator selects Approve and publish to put the article on the website.</li>
        </ol>
        <p>To choose stories for the daily email, go to <Link className="text-highlight underline" href="/pulse">Newsroom</Link>.</p>
      </WorkflowGuide>
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Article review queue">
        <Button type="button" variant={lane === 'incoming' ? 'primary' : 'secondary'} role="tab" aria-selected={lane === 'incoming'} onClick={() => { setLane('incoming'); setPages(['']); }}>
          Incoming stories
        </Button>
        <Button type="button" variant={lane === 'ready' ? 'primary' : 'secondary'} role="tab" aria-selected={lane === 'ready'} onClick={() => { setLane('ready'); setPages(['']); }}>
          Ready for article
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        {lane === 'incoming'
          ? 'Newest publication dates first. Open the publisher report, then confirm that it covers cybersecurity or dismiss it.'
          : 'Open a story to prepare or edit its website draft, or to review the published article.'}
      </p>
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setPages(['']);
          setSearch(term.trim());
        }}
      >
        <div className="flex-1">
          <label className="label" htmlFor="article-search">
            Find a headline
          </label>
          <Input id="article-search" maxLength={120} value={term} onChange={(e) => setTerm(e.target.value)} />
        </div>
        <Button variant="secondary">Search</Button>
      </form>
      {isPending && <p role="status">Loading stories…</p>}
      {isError && <Button onClick={() => refetch()}>Retry loading stories</Button>}
      {actionError && <p role="alert" className="text-destructive">{actionError}</p>}
      {data && !data.items.length && <EmptyState title="No matching stories" />}
      {data && (
        <>
          <ul className="divide-y divide-border">
            {data.items.map((row) => (
              <li key={row.id}>
                {lane === 'ready' ? (
                  <Link className="review-row" href={'/articles/' + row.id}>
                    <span>{row.title}</span>
                    <small>{row.articleApprovedAt ? 'Published' : row.hasDraft ? 'Draft' : 'Awaiting draft'}</small>
                  </Link>
                ) : (
                  <div className="space-y-2 py-4">
                    <p className="font-semibold">{row.title}</p>
                    <p className="text-sm text-muted-foreground">
                      {row.source || 'Unknown source'} · {row.publishedAt ? new Date(row.publishedAt).toLocaleString() : 'Date unconfirmed'}
                      {row.isCybersecurity === null ? ' · Awaiting classification' : row.isCybersecurity ? ' · Cyber candidate' : ' · AI marked non-cyber'}
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      {row.sourceUrl && <a className="text-highlight text-sm underline" href={row.sourceUrl} target="_blank" rel="noreferrer">Read publisher report</a>}
                      {canTriage && (
                        <>
                          <label className="text-sm" htmlFor={'region-' + row.id}>Region</label>
                          <select id={'region-' + row.id} className="input w-auto" value={regions[row.id] || row.cyberRegion || ''} onChange={(e) => setRegions((current) => ({ ...current, [row.id]: e.target.value as 'NG' | 'AF' | 'GLOBAL' }))}>
                            <option value="">Choose region</option><option value="NG">Nigeria</option><option value="AF">Africa</option><option value="GLOBAL">Global</option>
                          </select>
                          <label className="flex items-center gap-1 text-sm"><input type="checkbox" checked={threatIntel[row.id] ?? row.isThreatIntel ?? false} onChange={(e) => setThreatIntel((current) => ({ ...current, [row.id]: e.target.checked }))} />Threat intel</label>
                          <Button type="button" size="sm" disabled={busyId === row.id || !(regions[row.id] || row.cyberRegion) || !row.publishedAt || new Date(row.publishedAt) > new Date()} title={!row.publishedAt ? 'Confirm the publication date before sending this story to Article Review.' : undefined} onClick={() => triage(row, 'cyber')}>Confirm cybersecurity</Button>
                          <Button type="button" size="sm" variant="secondary" disabled={busyId === row.id} onClick={() => triage(row, 'dismiss')}>Dismiss</Button>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
          <nav aria-label="Review pages" className="flex items-center gap-3">
            <Button
              variant="secondary"
              disabled={pages.length === 1}
              onClick={() => setPages((p) => p.slice(0, -1))}
            >
              Previous
            </Button>
            <span>Page {pages.length}</span>
            <Button
              variant="secondary"
              disabled={!data.next}
              onClick={() => setPages((p) => [...p, data.next!])}
            >
              Next
            </Button>
          </nav>
        </>
      )}
    </div>
  );
}
