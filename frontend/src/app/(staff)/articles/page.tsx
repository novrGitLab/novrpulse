'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, EmptyState, Input, PageHeader } from '@/components/ui';
import WorkflowGuide from '@/components/pulse/WorkflowGuide';
import { useAuth } from '@/hooks/useAuth';
import { useRunPulseCollection } from '@/hooks/mutations';
import api from '@/lib/api';

const timezone = 'Africa/Lagos';
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
const timeFormat = new Intl.DateTimeFormat('en-NG', { timeZone: timezone, hour: '2-digit', minute: '2-digit' });
const statuses = [
  { value: 'review', label: 'To review' },
  { value: 'draft', label: 'Drafts' },
  { value: 'published', label: 'Published' },
] as const;
const regions = { NG: 'Nigeria', AF: 'Africa', GLOBAL: 'Global' };
type Status = (typeof statuses)[number]['value'];
type Region = keyof typeof regions;
type Story = {
  id: string;
  title: string;
  publishedAt: string;
  articleVersion: number;
  cyberRegion: Region | null;
  source: string | null;
  sourceUrl: string | null;
  summary: string;
};
type Queue = { items: Story[]; total: number; next: string | null };

function storyDetails(story: Story) {
  return [
    story.source || 'Publisher unavailable',
    timeFormat.format(new Date(story.publishedAt)),
    story.cyberRegion && regions[story.cyberRegion],
  ].filter(Boolean).join(' · ');
}

export default function Articles() {
  const [day, setDay] = useState(() => dayFormat.format(new Date()));
  useEffect(() => {
    const nextMidnight = Date.parse(day + 'T00:00:00+01:00') + 86_400_000;
    const updateDay = () => setDay(dayFormat.format(new Date()));
    const timer = window.setTimeout(updateDay, Math.max(0, nextMidnight - Date.now()));
    window.addEventListener('focus', updateDay);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', updateDay);
    };
  }, [day]);
  return <ReviewDesk key={day} day={day} />;
}

function ReviewDesk({ day }: { day: string }) {
  const { user } = useAuth();
  const router = useRouter();
  const cache = useQueryClient();
  const previewRef = useRef<HTMLElement>(null);
  const pull = useRunPulseCollection();
  const [status, setStatus] = useState<Status>('review');
  const [region, setRegion] = useState<Region | ''>('');
  const [term, setTerm] = useState('');
  const [search, setSearch] = useState('');
  const [pages, setPages] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [preparingId, setPreparingId] = useState<string>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const { data, isPending, isError, isFetching, refetch } = useQuery<Queue>({
    queryKey: ['article-queue', day, status, region, search, pages.at(-1)],
    queryFn: () => api('/articles', {
      query: { status, region: region || undefined, search: search || undefined, after: pages.at(-1) },
    }),
  });
  const selected = data?.items.find((story) => story.id === selectedId) ?? data?.items[0];
  const canEdit = user?.role === 'ADMIN' || user?.role === 'SENDER';
  const resetPage = () => { setPages([]); setSelectedId(undefined); };

  async function pullStories() {
    setError('');
    setNotice('');
    try {
      const result = await pull.mutateAsync();
      resetPage();
      await cache.invalidateQueries({ queryKey: ['article-queue'] });
      const classified = result?.classification?.status;
      if (classified !== 'completed') {
        setNotice('Collection finished. Some stories may still be waiting for classification.');
      } else {
        setNotice(result?.status === 'partial'
          ? 'Today’s queue was updated. Some sources did not return stories.'
          : 'Collection finished. Today’s queue is up to date.');
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not pull the latest stories.');
    }
  }

  async function prepareDraft(story: Story) {
    setError('');
    setPreparingId(story.id);
    try {
      await api('/articles/' + story.id + '/generate', { method: 'POST', body: { version: story.articleVersion } });
      void cache.invalidateQueries({ queryKey: ['article-queue'] });
      router.push('/articles/' + story.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not prepare the draft.');
    } finally {
      setPreparingId(undefined);
    }
  }

  return (
    <div className="mx-auto max-w-[1180px] space-y-5 p-4 sm:p-8">
      <PageHeader
        title="Article Review"
        description="Today · Lagos time"
        actions={
          <>
            {user?.role === 'ADMIN' && (
              <Button variant="secondary" size="sm" onClick={pullStories} disabled={pull.isPending}>
                {pull.isPending ? 'Pulling stories…' : 'Pull latest'}
              </Button>
            )}
            <Link className="text-sm text-highlight underline" href="/pulse">Newsroom</Link>
            {user?.role === 'ADMIN' && <Link className="text-sm text-muted-foreground underline" href="/articles/rejected">Rejected stories</Link>}
          </>
        }
      />
      <WorkflowGuide title="How to use Article Review">
        <p>Review cybersecurity stories published today. Pulse deduplicates collected stories before AI classifies candidates as Nigeria, Africa or Global.</p>
        <p>Select a headline, check the publisher report, and prepare or open the draft. A website article goes live after administrator approval.</p>
      </WorkflowGuide>
      {pull.isPending && <p role="status" className="text-sm text-muted-foreground">Collecting and classifying stories…</p>}
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {data && <p aria-live="polite" className="text-sm font-semibold">{data.total} cybersecurity {data.total === 1 ? 'story' : 'stories'} today</p>}
        <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
          event.preventDefault();
          setSearch(term.trim());
          resetPage();
        }}>
          <Input type="search" aria-label="Search headlines" placeholder="Search headlines" maxLength={120}
            value={term} onChange={(event) => { setTerm(event.target.value); if (!event.target.value) { setSearch(''); resetPage(); } }} />
          <Button variant="secondary" size="sm">Search</Button>
          <select aria-label="Story region" className="input w-auto" value={region} onChange={(event) => {
            setRegion(event.target.value as Region | '');
            resetPage();
          }}>
            <option value="">All regions</option>
            {Object.entries(regions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </form>
      </div>
      <div role="group" aria-label="Article status" className="flex flex-wrap gap-2 border-b border-border pb-3">
        {statuses.map(({ value, label }) => (
          <Button key={value} size="sm" variant={status === value ? 'primary' : 'ghost'} aria-pressed={status === value}
            onClick={() => { setStatus(value); resetPage(); }}>{label}</Button>
        ))}
      </div>
      {isPending && <p role="status">Loading today’s stories…</p>}
      {isError && <Button onClick={() => refetch()} disabled={isFetching}>Retry loading stories</Button>}
      {data && !selected && <EmptyState title="No matching stories today" description={search || region ? 'Try changing your filters.' : 'Check another status or pull the latest stories.'} />}
      {data && selected && (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <div className="order-2 space-y-3 lg:order-1">
            <ul className="space-y-2" aria-label="Today’s cybersecurity stories">
              {data.items.map((story) => (
                <li key={story.id}>
                  <button type="button" aria-pressed={story.id === selected.id}
                    className={'w-full rounded-lg border bg-card px-4 py-3 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring ' +
                      (story.id === selected.id ? 'border-primary' : 'border-border')}
                    onClick={() => {
                      setSelectedId(story.id);
                      if (!window.matchMedia('(min-width: 1024px)').matches) previewRef.current?.scrollIntoView({ block: 'start' });
                    }}>
                    <span className="block break-words font-semibold">{story.title}</span>
                    <span className="mt-1 block text-xs text-muted-foreground">{storyDetails(story)}</span>
                  </button>
                </li>
              ))}
            </ul>
            {(pages.length > 0 || data.next) && (
              <nav className="flex items-center gap-3" aria-label="Story pages">
                <Button size="sm" variant="secondary" disabled={!pages.length} onClick={() => { setPages(pages.slice(0, -1)); setSelectedId(undefined); }}>Previous</Button>
                <span className="text-sm text-muted-foreground">Page {pages.length + 1}</span>
                <Button size="sm" variant="secondary" disabled={!data.next} onClick={() => {
                  if (data.next) setPages([...pages, data.next]);
                  setSelectedId(undefined);
                }}>Next</Button>
              </nav>
            )}
          </div>
          <section ref={previewRef} aria-labelledby="preview-title" className="order-1 space-y-4 rounded-xl border border-border bg-card p-5 sm:p-7 lg:sticky lg:top-4 lg:order-2">
            <h2 id="preview-title" className="break-words font-serif text-2xl font-semibold sm:text-3xl">{selected.title}</h2>
            <p className="text-sm text-muted-foreground">{storyDetails(selected)}</p>
            {selected.sourceUrl && <a className="inline-block text-sm font-medium text-highlight underline" href={selected.sourceUrl} target="_blank" rel="noreferrer">Read publisher report</a>}
            {selected.summary && <p className="break-words text-sm leading-relaxed text-muted-foreground">{selected.summary}</p>}
            <div>
              {status === 'review' && canEdit ? (
                <Button onClick={() => prepareDraft(selected)} disabled={Boolean(preparingId)}>
                  {preparingId === selected.id ? 'Preparing draft…' : 'Prepare draft'}
                </Button>
              ) : (
                <Link className="btn-primary" href={'/articles/' + selected.id}>{status === 'draft' ? 'Open draft' : 'Open article'}</Link>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
