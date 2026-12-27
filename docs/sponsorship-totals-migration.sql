-- REVIEW ONLY. Apply only after explicit production authorization.
-- Keep the gate false until the formal test order is identified privately and marked.
begin;
alter table sponsorship_production_private.orders
 add column if not exists is_test boolean not null default false,
 add column if not exists settled_net_cents bigint,
 add column if not exists settlement_source text;
alter table sponsorship_production_private.orders
 add constraint sponsorship_settlement_valid check (
  (settled_net_cents is null and settlement_source is null)
  or (settled_net_cents is not null and settlement_source in ('provider','receipt')
      and settled_net_cents>=0 and settled_net_cents<=amount::bigint*100)
 );
create table sponsorship_production_private.totals_release (
 singleton boolean primary key default true check(singleton),
 enabled boolean not null default false
);
insert into sponsorship_production_private.totals_release(singleton, enabled) values(true,false);
alter table sponsorship_production_private.totals_release enable row level security;
revoke all on sponsorship_production_private.totals_release from public,anon,authenticated;
-- This is a private server-only aggregate, not a publicly callable RPC.
create function sponsorship_production_private.public_sponsorship_totals()
returns table(gross_cents bigint,net_cents bigint,net_complete boolean)
language sql stable security definer set search_path=pg_catalog as $$
  with eligible as (
    select (o.amount::bigint-o.refund_amount::bigint)*100 as gross,
           case when o.state='verified_paid' and o.refund_amount=0 then o.settled_net_cents else null end as net
    from sponsorship_production_private.orders o
    where o.environment='production' and o.state in ('verified_paid','partial_refund')
      and not o.is_test and not o.requires_review
      and o.verified_paid_at is not null and o.last_verified_at>=o.verified_paid_at
      and o.refund_amount between 0 and o.amount-1
  )
  select coalesce(sum(gross),0)::bigint,coalesce(sum(net),0)::bigint,
         coalesce(bool_and(net is not null),true)
  from eligible
  having exists(select 1 from sponsorship_production_private.totals_release where singleton and enabled)
$$;
revoke all on function sponsorship_production_private.public_sponsorship_totals() from public,anon,authenticated;
grant execute on function sponsorship_production_private.public_sponsorship_totals() to oen_checkout_web_login;
grant update(settled_net_cents,settlement_source) on sponsorship_production_private.orders to oen_checkout_worker_login;
grant select(settlement_source) on sponsorship_production_private.orders to oen_checkout_worker_login;
commit;
-- DO NOT commit private identifiers or execute these placeholders:
-- Match formal test by verified checkout/order ID, NOT amount. Mark test in a transaction.
-- Match receipt to exact paid order; record verified net in minor units and settlement_source='receipt'.
-- Enable totals_release only after classification, receipt match, privacy review, and DB checks.
-- For partial refunds, current aggregate keeps only confirmed retained gross; net remains unknown
-- until refund/fee adjustment is reconciled. Full/refund-pending and review rows are excluded.
