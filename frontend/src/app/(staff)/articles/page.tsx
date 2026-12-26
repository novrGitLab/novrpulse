'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/hooks/useAuth';
import { useRunPulseCollection } from '@/hooks/mutations';
import api from '@/lib/api';
import { Button, EmptyState, Input, PageHeader } from '@/components/ui';
import WorkflowGuide from '@/components/pulse/WorkflowGuide';

type Story = {
  id: string;
  title: string;
  publishedAt: string;
  source: string | null;
  hasDraft: boolean;
  articleApprovedAt: string | null;
};

export default function Articles() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const pull = useRunPulseCollection();
  const [term, setTerm] = useState('');
  const [search, setSearch] = useState('');
  const [pages, setPages] = useState<string[]>(['']);
  const [notice, setNotice] = useState('');
  const [pullError, setPullError] = useState('');
  const after = pages.at(-1);
  const { data, isPending, isError, isFetching, refetch } = useQuery<{ items: Story[]; next: string | null }>({
    queryKey: ['article-queue', search, after],
    queryFn: () => api('/articles', { query: { ...(search && { search }), ...(after && { after }) } }),
  });

  async function pullStories() {
    setNotice('');
    setPullError('');
    try {
      const result = await pull.mutateAsync();
      setPages(['']);
      setTerm('');
      setSearch('');
      await queryClient.invalidateQueries({ queryKey: ['article-queue'] });
      const status = result?.classification?.status;
      setNotice(
        status === 'partial' || status === 'failed' || status === 'not_configured'
          ? 'Collection finished. Some stories could not be classified, so the list shows the cybersecurity stories already identified.'
          : 'Collection finished. The latest cybersecurity stories are shown below.',
      );
    } catch (error) {
      setPullError(error instanceof Error ? error.message : 'Could not pull the latest stories.');
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 sm:p-8">
      <PageHeader
        title="Article review"
        description="Open a cybersecurity story to prepare and review it for the Pulse website."
        actions={
          <>
            {user?.role === 'ADMIN' && (
              <Button size="sm" onClick={pullStories} disabled={pull.isPending}>
                {pull.isPending ? 'Pulling stories…' : 'Pull latest stories'}
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={() => refetch()} disabled={isFetching}>
              {isFetching ? 'Refreshing…' : 'Refresh'}
            </Button>
            <Link className="btn-secondary" href="/pulse">Newsroom</Link>
            {user?.role === 'ADMIN' && <Link className="btn-secondary" href="/articles/rejected">Rejected stories</Link>}
          </>
        }
      />
      <WorkflowGuide title="How to use Article review">
        <ol className="list-decimal space-y-2 pl-5">
          <li><strong>Find a story.</strong> Cybersecurity stories are listed newest first. Administrators can select Pull latest stories to collect and classify more. Refresh reloads the existing list.</li>
          <li><strong>Prepare a draft.</strong> Open a headline, read the publisher report, and check the facts and attribution before saving.</li>
          <li><strong>Publish to the website.</strong> An administrator selects Approve and publish once the draft is ready.</li>
        </ol>
        <p>To choose stories for the daily email, go to <Link className="text-highlight underline" href="/pulse">Newsroom</Link>.</p>
      </WorkflowGuide>
      {pull.isPending && <p role="status" className="text-sm text-muted-foreground">Collecting and classifying stories. This can take a few minutes.</p>}
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
      {pullError && <p role="alert" className="text-sm text-destructive">{pullError}</p>}
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setPages(['']);
          setSearch(term.trim());
        }}
      >
        <div className="flex-1">
          <label className="label" htmlFor="article-search">Find a headline</label>
          <Input id="article-search" maxLength={120} value={term} onChange={(e) => setTerm(e.target.value)} />
        </div>
        <Button variant="secondary">Search</Button>
      </form>
      {isPending && <p role="status">Loading cybersecurity stories…</p>}
      {isError && <Button onClick={() => refetch()}>Retry loading stories</Button>}
      {data && !data.items.length && (
        <EmptyState
          title={search ? 'No cybersecurity stories match this headline' : 'No cybersecurity stories to show yet'}
          description={search ? 'Try a shorter search.' : 'Stories appear here once Pulse identifies them as cybersecurity coverage.'}
        />
      )}
      {data && (
        <>
          <ul className="divide-y divide-border" aria-label="Cybersecurity stories">
            {data.items.map((story) => (
              <li key={story.id}>
                <Link className="review-row" href={'/articles/' + story.id}>
                  <span>
                    <span className="block">{story.title}</span>
                    <small className="text-muted-foreground">
                      {story.source || 'Unknown publisher'} · {new Date(story.publishedAt).toLocaleString()}
                    </small>
                  </span>
                  <small>{story.articleApprovedAt ? 'Published' : story.hasDraft ? 'Draft' : 'Awaiting draft'}</small>
                </Link>
              </li>
            ))}
          </ul>
          {(pages.length > 1 || data.next) && (
            <nav aria-label="Review pages" className="flex items-center gap-3">
              <Button variant="secondary" disabled={pages.length === 1} onClick={() => setPages((p) => p.slice(0, -1))}>
                Previous
              </Button>
              <span>Page {pages.length}</span>
              <Button variant="secondary" disabled={!data.next} onClick={() => { if (data.next) setPages([...pages, data.next]); }}>
                Next
              </Button>
            </nav>
          )}
        </>
      )}
    </div>
  );
}
