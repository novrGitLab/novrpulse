# Article Review intake and AI budget

## Editorial flow

The collection pilot imports evidence without drafting or publishing. Staff open
**Article Review → Incoming stories**, where new, unreviewed imports are ordered
by arrival time even if AI classification has not run. The publisher report is
linked for verification.

An ADMIN or SENDER can confirm a cybersecurity story after selecting Nigeria,
Africa or Global, or dismiss it. Confirmation completes the classification flags
without an LLM call, marks the story accepted, and moves it to **Ready for
article**. The existing editor can then prepare a draft. Only an ADMIN can
publish it to the website. Accepted cybersecurity stories are also eligible for
the newsroom and Build Today's Edition; this action does not publish or send an
edition automatically. The current Build Today's Edition picker still limits its
news wire to stories published today in Lagos time; older arrivals remain
available in Article Review but do not automatically enter today's picker.

An unknown or future publication date can be inspected in Incoming, but must be
corrected before confirmation. Denied-licence sources are excluded. Existing
Article Review eligibility still gates drafting and publication.

## AI usage policy for the pilot

- The minute cursor worker makes zero LLM calls. Do not invoke classification
  on every minute tick or every empty collector poll.
- Staff confirmation is a zero-LLM classification decision. The existing
  classifier skips stories whose classification flags are complete.
- Keep every arrival visible if AI is unavailable, slow, or rate limited.
- Before adding background classification, meter **new unique stories** and
  provider calls per UTC day. Use a hard daily request cap below the account's
  actual quota, a bounded backlog, and no retries on quota or authentication
  failures. Measure calls, tokens, classification coverage and review latency.
- The current `classifyEvents` batch can fall back to one call per uncovered
  story. Do not infer AI usage from the number of collection passes; measure
  actual calls before enabling it in the pilot.

This branch does not activate background classification, change provider keys,
or enable the production pilot.
