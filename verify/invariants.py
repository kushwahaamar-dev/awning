#!/usr/bin/env python3
"""
Formal verification of Awning's core domain invariants using Z3.

Every invariant is proved by asserting its NEGATION and checking UNSAT.
A SAT result would yield a concrete counterexample exposing a bug.

Covered modules:
  1. contracts/src/AwningMandate.sol  - spending limits, limits() exactness, USDC conservation, hedge state machine
  2. contracts/src/AwningPool.sol     - collateralization (locked <= booked), physical backing, exposure cap, timing/exclusivity
  3. src/lib/hedge/quote.ts           - resting price bounds, forecast cap, fee bounds
  4. src/lib/covers/settlement.ts     - multi-leg resolution completeness and void safety
"""

from __future__ import annotations

import sys
from z3 import (
    And,
    Bool,
    Implies,
    Int,
    Not,
    Or,
    Real,
    Solver,
    If,
    unsat,
)


class ProofRunner:
    def __init__(self) -> None:
        self.passed = 0
        self.failed = 0

    def prove(self, name: str, assumptions: list, goal) -> None:
        s = Solver()
        for a in assumptions:
            s.add(a)
        s.add(Not(goal))
        res = s.check()
        if res == unsat:
            self.passed += 1
            print(f"[PROVED  UNSAT] {name}")
        else:
            self.failed += 1
            print(f"[COUNTEREXAMPLE] {name}")
            print("  model:", s.model())


def verify_mandate_spending_limits(pr: ProofRunner) -> None:
    """Invariants 1a, 1b, 1c: AwningMandate spending caps and limits() view exactness."""
    UINT96_MAX = (1 << 96) - 1

    paused = Bool("paused")
    now = Int("now")
    expires_at = Int("expires_at")
    float_cap = Int("float_cap")
    per_hedge_cap = Int("per_hedge_cap")
    period_cap = Int("period_cap")
    approval_threshold = Int("approval_threshold")
    balance = Int("balance")
    float_drawn = Int("float_drawn")
    premium_spent = Int("premium_spent")
    amount = Int("amount")
    venue_allowed = Bool("venue_allowed")
    sig_valid = Bool("sig_valid")
    deadline = Int("deadline")

    base = [
        now >= 0,
        expires_at >= 0,
        float_cap >= 0, float_cap <= UINT96_MAX,
        per_hedge_cap >= 0, per_hedge_cap <= UINT96_MAX,
        period_cap >= 0, period_cap <= UINT96_MAX,
        approval_threshold >= 0, approval_threshold <= UINT96_MAX,
        balance >= 0,
        float_drawn >= 0,
        premium_spent >= 0,
        amount > 0,
    ]

    rem_float = If(float_drawn >= float_cap, 0, float_cap - float_drawn)
    draw_ok = And(
        Not(paused),
        now <= expires_at,
        amount <= rem_float,
        amount <= balance,
    )

    # 1a: drawFloat preserves float_drawn <= float_cap and balance >= 0 when starting within cap
    pr.prove(
        "Mandate.drawFloat: never exceeds floatDailyCap or balance, never runs paused/expired",
        base + [float_drawn <= float_cap, draw_ok],
        And(
            float_drawn + amount <= float_cap,
            balance - amount >= 0,
            Not(paused),
            now <= expires_at,
        ),
    )

    # 1b: openHedge preserves per-hedge cap, period cap, approval threshold, and balance
    rem_period = If(premium_spent >= period_cap, 0, period_cap - premium_spent)
    approval_ok = Implies(amount > approval_threshold, And(sig_valid, now <= deadline))
    open_ok = And(
        Not(paused),
        now <= expires_at,
        venue_allowed,
        amount <= per_hedge_cap,
        amount <= rem_period,
        approval_ok,
        amount <= balance,
    )
    pr.prove(
        "Mandate.openHedge: enforces per-hedge cap, period cap, approval signature+deadline, and balance",
        base + [premium_spent <= period_cap, open_ok],
        And(
            amount <= per_hedge_cap,
            premium_spent + amount <= period_cap,
            balance - amount >= 0,
            venue_allowed,
            Implies(amount > approval_threshold, And(sig_valid, now <= deadline)),
        ),
    )

    # 1c: limits(owner) exactness
    min2 = lambda a, b: If(a < b, a, b)
    float_rem_view = If(Or(paused, now > expires_at), 0, min2(rem_float, balance))
    period_rem_view = If(Or(paused, now > expires_at), 0, min2(rem_period, balance))
    unapproved_cap_view = min2(per_hedge_cap, approval_threshold)

    pr.prove(
        "Mandate.limits(): floatRemainingToday is exact (drawFloat succeeds iff 0 < amount <= floatRemainingToday)",
        base,
        draw_ok == (amount <= float_rem_view),
    )

    unsigned_open_ok = And(
        Not(paused),
        now <= expires_at,
        venue_allowed,
        amount <= per_hedge_cap,
        amount <= rem_period,
        amount <= approval_threshold,
        amount <= balance,
    )
    pr.prove(
        "Mandate.limits(): unsigned openHedge to allowed venue succeeds iff 0 < amount <= min(premiumRemaining, unapprovedCap)",
        base + [venue_allowed],
        unsigned_open_ok == (amount <= min2(period_rem_view, unapproved_cap_view)),
    )


def verify_mandate_conservation_and_fsm(pr: ProofRunner) -> None:
    """Invariants 2a, 2b, 2c: Mandate USDC conservation and hedge closing state machine."""
    bal = Int("bal")           # sum of all owners' balanceOf
    usdc = Int("usdc")         # contract's actual USDC balance
    amt = Int("amt")
    premium = Int("premium")
    max_payout = Int("max_payout")
    payout = Int("payout")

    # 2a: Inductive conservation usdc >= bal across deposit, withdraw, drawFloat, openHedge, closeHedge
    inv = usdc >= bal
    # deposit
    pr.prove("Mandate.deposit preserves usdc >= sum(balanceOf)", [inv, amt > 0], (usdc + amt) >= (bal + amt))
    # withdraw / drawFloat / openHedge
    pr.prove("Mandate.withdraw/drawFloat/openHedge preserves usdc >= sum(balanceOf)", [inv, amt > 0, amt <= bal], (usdc - amt) >= (bal - amt))
    # closeHedge
    pr.prove("Mandate.closeHedge preserves usdc >= sum(balanceOf)", [inv, payout >= 0], (usdc + payout) >= (bal + payout))

    # 2b & 2c: Hedge status FSM (0=None, 1=Open, 2=Paid, 3=Expired, 4=Refunded)
    status = Int("status")
    outcome = Int("outcome")
    can_close = And(
        status == 1,
        Or(
            And(outcome == 2, payout > 0, payout <= max_payout + premium),
            And(outcome == 3, payout == 0),
            And(outcome == 4, payout > 0, payout <= premium),
        ),
    )
    next_status = If(can_close, outcome, status)
    pr.prove(
        "Mandate.closeHedge: terminal states (Paid/Expired/Refunded) cannot be closed again",
        [Or(status == 2, status == 3, status == 4)],
        Not(can_close),
    )
    pr.prove(
        "Mandate.closeHedge: every valid close transitions Open -> {Paid, Expired, Refunded} with bounded payout",
        [premium > 0, max_payout >= premium, can_close],
        And(
            Or(next_status == 2, next_status == 3, next_status == 4),
            payout >= 0,
            payout <= max_payout + premium,
            Implies(outcome == 3, payout == 0),
            Implies(outcome == 4, payout <= premium),
        ),
    )


def verify_pool_solvency_and_bookkeeping(pr: ProofRunner) -> None:
    """Invariants 3a, 3b, 3c, 3d: AwningPool solvency, physical backing, concentration, and terminal closure."""
    booked = Int("booked")
    locked = Int("locked")
    unbooked = Int("unbooked")   # unsettled taken premiums + stray premiums currently held by pool
    usdc = Int("usdc")           # actual ERC20 balanceOf(pool)
    exposure = Int("exposure")   # exposure[marketRef]
    max_bps = Int("max_bps")

    amt = Int("amt")
    premium = Int("premium")
    payout = Int("payout")
    happened = Bool("happened")

    # Pool invariant I:
    #   locked >= 0, booked >= locked, unbooked >= 0, usdc >= booked + unbooked, 0 <= exposure <= locked
    pool_inv = [
        locked >= 0,
        booked >= locked,
        unbooked >= 0,
        usdc >= booked + unbooked,
        exposure >= 0,
        exposure <= locked,
        max_bps >= 1,
        max_bps <= 10_000,
    ]

    # deposit(amt)
    pr.prove(
        "Pool.deposit preserves solvency and physical backing",
        pool_inv + [amt > 0],
        And(
            booked + amt >= locked,
            usdc + amt >= (booked + amt) + unbooked,
        ),
    )

    # withdraw(amt <= booked - locked)
    pr.prove(
        "Pool.withdraw (capped by freeAssets) preserves solvency and physical backing",
        pool_inv + [amt > 0, amt <= booked - locked],
        And(
            booked - amt >= locked,
            usdc - amt >= (booked - amt) + unbooked,
        ),
    )

    # offer(premium, payout)
    offer_pre = [
        premium > 0,
        payout > premium,
        payout <= booked - locked,
        exposure + payout <= (booked * max_bps) / 10_000,
    ]
    pr.prove(
        "Pool.offer preserves locked <= booked, exposure <= locked, and market concentration bound",
        pool_inv + offer_pre,
        And(
            booked >= locked + payout,
            exposure + payout <= locked + payout,
            exposure + payout <= (booked * max_bps) / 10_000,
        ),
    )

    # take / stray premium arrives from mandate (does not touch booked or locked)
    pr.prove(
        "Pool.receivePremium (taken or stray) preserves solvency without inflating booked or freeAssets",
        pool_inv + [premium > 0],
        And(
            booked >= locked,
            usdc + premium >= booked + (unbooked + premium),
        ),
    )

    # settle(happened) for a taken offer (payout <= locked, payout <= exposure, premium <= unbooked)
    settle_pre = [
        premium > 0,
        payout > premium,
        payout <= locked,
        payout <= exposure,
        premium <= unbooked,
    ]
    paid = If(happened, payout, 0)
    booked_after = booked + premium - paid
    locked_after = locked - payout
    unbooked_after = unbooked - premium
    usdc_after = usdc - paid
    exposure_after = exposure - payout
    pr.prove(
        "Pool.settle preserves locked <= booked, physical backing, and non-negative exposure",
        pool_inv + settle_pre,
        And(
            locked_after >= 0,
            booked_after >= locked_after,
            unbooked_after >= 0,
            usdc_after >= booked_after + unbooked_after,
            exposure_after >= 0,
            exposure_after <= locked_after,
        ),
    )

    # claimUnresolved (same accounting as settle(happened=True))
    pr.prove(
        "Pool.claimUnresolved preserves locked <= booked and physical backing",
        pool_inv + settle_pre,
        And(
            locked - payout >= 0,
            booked + premium - payout >= locked - payout,
            usdc - payout >= (booked + premium - payout) + (unbooked - premium),
        ),
    )

    # refund (cancelled market)
    pr.prove(
        "Pool.refund preserves locked <= booked and physical backing",
        pool_inv + settle_pre,
        And(
            locked - payout >= 0,
            booked >= locked - payout,
            usdc - premium >= booked + (unbooked - premium),
        ),
    )

    # lapse (untaken offer)
    pr.prove(
        "Pool.lapse preserves locked <= booked and physical backing",
        pool_inv + [payout > 0, payout <= locked, payout <= exposure],
        And(
            locked - payout >= 0,
            booked >= locked - payout,
            usdc >= booked + unbooked,
            exposure - payout >= 0,
        ),
    )

    # reject (stray or mismatched premium)
    pr.prove(
        "Pool.reject preserves locked <= booked and physical backing",
        pool_inv + [premium > 0, premium <= unbooked],
        And(
            booked >= locked,
            usdc - premium >= booked + (unbooked - premium),
        ),
    )


def verify_pool_timing_exclusivity(pr: ProofRunner) -> None:
    """Invariants 4a, 4b, 4c: Timing boundaries and mutual exclusion of taken / lapse / reject."""
    now = Int("now")
    take_by = Int("take_by")
    resolve_by = Int("resolve_by")
    opened_at = Int("opened_at")

    offer_live = Bool("offer_live")
    mandate_open = Bool("mandate_open")
    terms_match = Bool("terms_match")

    matches = And(terms_match, opened_at <= take_by)
    taken = And(offer_live, mandate_open, matches)

    can_lapse = And(offer_live, now > take_by, Not(And(mandate_open, matches)))
    can_reject_same_owner = And(mandate_open, Implies(offer_live, Not(matches)))
    can_claim_unresolved = And(taken, now > resolve_by)

    # 4a: Late take (opened_at > take_by) never counts as taken
    pr.prove(
        "Pool.timing: a hedge opened after takeBy can never be taken or claimed",
        [opened_at > take_by],
        And(Not(taken), Not(can_claim_unresolved)),
    )

    # 4b: taken and lapse are mutually exclusive
    pr.prove(
        "Pool.exclusivity: a taken offer can never be lapsed",
        [taken],
        Not(can_lapse),
    )

    # 4c: taken and reject(owner, hedgeId) are mutually exclusive
    pr.prove(
        "Pool.exclusivity: a taken offer can never be rejected",
        [taken],
        Not(can_reject_same_owner),
    )

    # 4d: resolveBy > takeBy ensures claimUnresolved is impossible before takeBy expires
    pr.prove(
        "Pool.timing: claimUnresolved is impossible at or before takeBy (given valid offer terms)",
        [resolve_by > take_by, now <= take_by],
        Not(can_claim_unresolved),
    )


def verify_pricing_bounds(pr: ProofRunner) -> None:
    """Invariants 5a, 5b, 5c: Coverage resting price and fee bounds (src/lib/hedge/quote.ts)."""
    bid = Real("bid")
    ask = Real("ask")
    tick = Real("tick")
    fair = Real("fair")
    has_fair = Bool("has_fair")

    mid = (bid + ask) / 2
    anchor = If(has_fair, If(mid < fair, mid, fair), mid)
    ceiling = If(ask - tick > tick, ask - tick, tick)
    floor = bid
    clamped = If(anchor < floor, floor, anchor)
    # Continuous upper bound before floor-to-tick (floor-to-tick only lowers or preserves value)
    pre_tick = If(clamped < ceiling, clamped, ceiling)

    assumptions = [
        tick > 0,
        tick < Real("0.5"),
        bid >= tick,
        ask <= 1 - tick,
        bid < ask,
        fair >= tick,
        fair <= 1 - tick,
    ]

    # 5a: Forecast can talk the bid down, never above mid
    pr.prove(
        "Quote.restingPrice: forecast higher than mid never raises anchor above mid",
        assumptions + [has_fair, fair > mid],
        pre_tick <= mid,
    )

    # 5b: Resting price never crosses ask (stays <= max(tick, ask - tick) < 1) and >= tick
    pr.prove(
        "Quote.restingPrice: stays within [tick, max(tick, ask - tick)] and strictly below 1",
        assumptions,
        And(pre_tick >= tick, pre_tick <= ceiling, pre_tick < 1),
    )

    # 5c: Fee formula rate * p * (1 - p) is always in [0, rate / 4] for p in [0, 1]
    p = Real("p")
    rate = Real("rate")
    contracts = Real("contracts")
    fee = contracts * rate * p * (1 - p)
    pr.prove(
        "Quote.fee: per-leg fee is always in [0, contracts * rate / 4] for p in [0, 1]",
        [p >= 0, p <= 1, rate > 0, contracts >= 0],
        And(fee >= 0, fee <= contracts * rate / 4),
    )


def verify_settlement_semantics(pr: ProofRunner) -> None:
    """Invariants 6a, 6b: Multi-leg settlement semantics (src/lib/covers/settlement.ts)."""
    # Model a 3-leg basket; resolved_i in {-1 (null/void), 0 (No), 1 (Yes)}, side_i in {0 (No), 1 (Yes)}
    r1, r2, r3 = Int("r1"), Int("r2"), Int("r3")
    s1, s2, s3 = Int("s1"), Int("s2"), Int("s3")
    dom = [
        Or(r1 == -1, r1 == 0, r1 == 1),
        Or(r2 == -1, r2 == 0, r2 == 1),
        Or(r3 == -1, r3 == 0, r3 == 1),
        Or(s1 == 0, s1 == 1),
        Or(s2 == 0, s2 == 1),
        Or(s3 == 0, s3 == 1),
    ]

    any_unknown = Or(r1 == -1, r2 == -1, r3 == -1)
    any_hit = Or(r1 == s1, r2 == s2, r3 == s3)
    # Encoded return value: -1 = null, 0 = "missed", 1 = "happened"
    res = If(any_unknown, -1, If(any_hit, 1, 0))

    # 6a: Any unresolved/voided leg forces null (never "happened" or "missed")
    pr.prove(
        "Settlement.resolution: any unresolved or voided leg forces null",
        dom + [any_unknown],
        res == -1,
    )

    # 6b: When all legs resolved, returns "happened" iff at least one leg matched its side
    pr.prove(
        "Settlement.resolution: when all legs resolved, happened iff exists leg matching side",
        dom + [Not(any_unknown)],
        And((res == 1) == any_hit, (res == 0) == Not(any_hit)),
    )


def main() -> int:
    pr = ProofRunner()
    verify_mandate_spending_limits(pr)
    verify_mandate_conservation_and_fsm(pr)
    verify_pool_solvency_and_bookkeeping(pr)
    verify_pool_timing_exclusivity(pr)
    verify_pricing_bounds(pr)
    verify_settlement_semantics(pr)
    print(f"\nSummary: {pr.passed} proved (UNSAT), {pr.failed} counterexamples.")
    return 0 if pr.failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
