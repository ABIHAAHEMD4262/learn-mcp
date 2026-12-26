-- 0018: the outbox needs no "sent" mark (step 15, prompt 4, part 2).
--
-- One event can go to many subscribers, so "sent" is not one yes or no. Each subscription remembers
-- the last event number it was given instead (src/state/company-events.ts). Nothing ever wrote
-- sent_at. Without it the server's role can only add events: it can change nothing about them.

DROP INDEX public.event_outbox_unsent;
ALTER TABLE public.event_outbox DROP COLUMN sent_at;
