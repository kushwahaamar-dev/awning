// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {AwningMandate} from "../src/AwningMandate.sol";
import {AwningPool} from "../src/AwningPool.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

/// @notice Property-based fuzz tests derived directly from historical bug-fix commits:
/// - 631fae3: late takes after takeBy, cross-owner hedgeId isolation, unbooked stray premiums, claimUnresolved bounds
/// - 0401ccc: Paid outcome payout bound (1 .. maxPayout + premium) for partial fills
contract BugHistoryFuzzTest is Test {
    uint256 constant T0 = 680 * 30 days;

    MockUSDC usdc;
    AwningMandate mandate;
    AwningPool pool;

    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address attacker = makeAddr("attacker");
    address attackerAgent = makeAddr("attackerAgent");
    address underwriter = makeAddr("underwriter");
    address resolver = makeAddr("resolver");
    address backer = makeAddr("backer");

    bytes32 constant MARKET = keccak256("gemini:austin-high");

    function setUp() public {
        vm.warp(T0);
        usdc = new MockUSDC();
        mandate = new AwningMandate(usdc);
        pool = new AwningPool(mandate, underwriter, resolver, 5_000);
    }

    function _seedPool(uint256 amount) internal {
        usdc.mint(backer, amount);
        vm.startPrank(backer);
        usdc.approve(address(pool), amount);
        pool.deposit(amount, backer);
        vm.stopPrank();
    }

    function _fundOwner(address who, address whoAgent, uint256 amount) internal {
        usdc.mint(who, amount);
        vm.startPrank(who);
        usdc.approve(address(mandate), amount);
        mandate.deposit(amount);
        mandate.setPolicy(
            whoAgent,
            uint64(block.timestamp + 365 days),
            type(uint96).max,
            type(uint96).max,
            type(uint96).max,
            type(uint96).max
        );
        mandate.setVenue(address(pool), true);
        vm.stopPrank();
    }

    /// @dev Regression property for commit 631fae3:
    /// A premium paid after `takeBy` must NEVER count as taking the offer, must NEVER block `lapse`,
    /// must be refundable via `reject`, and must leave `pool.totalAssets()` untouched.
    function testFuzz_lateTakeNeverCountsAndIsRejectable(
        uint96 poolSeed,
        uint96 premium,
        uint96 payout,
        uint32 takeWindow,
        uint32 lateBy
    ) public {
        poolSeed = uint96(bound(poolSeed, 2_000e6, 10_000_000e6));
        uint256 maxPayoutAllowed = (uint256(poolSeed) * 5_000) / 10_000;
        payout = uint96(bound(payout, 2, maxPayoutAllowed));
        premium = uint96(bound(premium, 1, payout - 1));
        takeWindow = uint32(bound(takeWindow, 1, 7 days));
        lateBy = uint32(bound(lateBy, 1, 30 days));

        _seedPool(poolSeed);
        _fundOwner(owner, agent, premium);

        uint64 takeBy = uint64(block.timestamp + takeWindow);
        uint64 resolveBy = uint64(uint256(takeBy) + 3 days);
        bytes32 hedgeId = keccak256(abi.encode("late", poolSeed, premium, payout));

        vm.prank(underwriter);
        pool.offer(hedgeId, owner, premium, payout, MARKET, takeBy, resolveBy);

        // Warp strictly past takeBy and pay premium through mandate
        vm.warp(uint256(takeBy) + lateBy);
        vm.prank(agent);
        bool ok = mandate.openHedge(owner, hedgeId, address(pool), premium, payout, MARKET, 0, "");
        assertTrue(ok);

        // Late take must not count as taken, and booked totalAssets must remain unchanged
        assertFalse(pool.taken(hedgeId));
        assertEq(pool.totalAssets(), poolSeed);
        assertEq(pool.locked(), payout);

        // Anyone can reject: refunds full premium and unlocks the offer
        pool.reject(owner, hedgeId);
        assertEq(mandate.balanceOf(owner), premium);
        assertEq(pool.locked(), 0);
        assertEq(pool.exposure(MARKET), 0);
        assertEq(pool.totalAssets(), poolSeed);
    }

    /// @dev Regression property for commit 631fae3:
    /// Hedge ids are scoped per owner (`hedgeKey(owner, hedgeId)`). Another account paying the pool
    /// with the same `hedgeId` cannot block `owner` from taking the offer or hijack settlement.
    function testFuzz_otherOwnerCannotBlockOrStealOffer(
        uint96 premium,
        uint96 payout,
        bytes32 hedgeId,
        bool happened
    ) public {
        uint256 poolSeed = 1_000_000e6;
        payout = uint96(bound(payout, 2, 500_000e6));
        premium = uint96(bound(premium, 1, payout - 1));

        _seedPool(poolSeed);
        _fundOwner(owner, agent, premium);
        _fundOwner(attacker, attackerAgent, premium);

        uint64 takeBy = uint64(block.timestamp + 1 hours);
        uint64 resolveBy = uint64(block.timestamp + 3 days);

        vm.prank(underwriter);
        pool.offer(hedgeId, owner, premium, payout, MARKET, takeBy, resolveBy);

        // Attacker front-runs the exact same hedgeId
        vm.prank(attackerAgent);
        assertTrue(
            mandate.openHedge(attacker, hedgeId, address(pool), premium, payout, MARKET, 0, "")
        );
        assertFalse(pool.taken(hedgeId));

        // Rejecting attacker's stray hedge refunds attacker without closing owner's live offer
        pool.reject(attacker, hedgeId);
        assertEq(mandate.balanceOf(attacker), premium);
        assertEq(pool.locked(), payout);

        // Owner can still take the offer cleanly and settle
        vm.prank(agent);
        assertTrue(mandate.openHedge(owner, hedgeId, address(pool), premium, payout, MARKET, 0, ""));
        assertTrue(pool.taken(hedgeId));

        vm.prank(resolver);
        pool.settle(hedgeId, happened, bytes32(uint256(1)));

        uint256 expectedPayout = happened ? payout : 0;
        assertEq(mandate.balanceOf(owner), expectedPayout);
        assertEq(pool.totalAssets(), poolSeed + premium - expectedPayout);
        assertEq(pool.locked(), 0);
    }

    /// @dev Regression property for commit 631fae3:
    /// Unsolicited / stray premiums sent to the pool never inflate `totalAssets`, `freeAssets`,
    /// or `maxWithdraw`, and can always be returned in full via `reject`.
    function testFuzz_strayPremiumNeverInflatesFreeAssets(
        uint96 poolSeed,
        uint96 strayPremium,
        uint96 strayPayout,
        bytes32 hedgeId
    ) public {
        poolSeed = uint96(bound(poolSeed, 1e6, 10_000_000e6));
        strayPremium = uint96(bound(strayPremium, 1, 1_000_000e6));
        strayPayout = uint96(bound(strayPayout, strayPremium, type(uint96).max));

        _seedPool(poolSeed);
        _fundOwner(owner, agent, strayPremium);

        uint256 assetsBefore = pool.totalAssets();
        uint256 freeBefore = pool.freeAssets();
        uint256 maxWBefore = pool.maxWithdraw(backer);

        vm.prank(agent);
        assertTrue(
            mandate.openHedge(
                owner, hedgeId, address(pool), strayPremium, strayPayout, MARKET, 0, ""
            )
        );

        assertEq(pool.totalAssets(), assetsBefore);
        assertEq(pool.freeAssets(), freeBefore);
        assertEq(pool.maxWithdraw(backer), maxWBefore);
        assertEq(usdc.balanceOf(address(pool)), poolSeed + strayPremium);

        pool.reject(owner, hedgeId);
        assertEq(mandate.balanceOf(owner), strayPremium);
        assertEq(usdc.balanceOf(address(pool)), poolSeed);
        assertEq(pool.totalAssets(), assetsBefore);
    }

    /// @dev Regression property for commit 0401ccc:
    /// `AwningMandate.closeHedge` with `HedgeStatus.Paid` accepts any payout in `[1, maxPayout + premium]`
    /// (to allow winnings + unspent premium on partial fills) and rejects `0` or `> maxPayout + premium`.
    function testFuzz_paidPayoutBoundAllowsUnspentPremium(
        uint96 premium,
        uint96 maxPayout,
        uint256 payout
    ) public {
        premium = uint96(bound(premium, 1, 10_000_000e6));
        maxPayout = uint96(bound(maxPayout, premium, 100_000_000e6));
        uint256 maxAllowed = uint256(maxPayout) + uint256(premium);
        // Bound payout to cover 0, valid range, and above-upper-bound cases
        payout = bound(payout, 0, maxAllowed + 1_000e6);

        address venue = makeAddr("customVenue");
        usdc.mint(owner, premium);
        vm.startPrank(owner);
        usdc.approve(address(mandate), premium);
        mandate.deposit(premium);
        mandate.setPolicy(
            agent,
            uint64(block.timestamp + 30 days),
            0,
            type(uint96).max,
            type(uint96).max,
            type(uint96).max
        );
        mandate.setVenue(venue, true);
        vm.stopPrank();

        bytes32 hedgeId = keccak256(abi.encode("partial-fill", premium, maxPayout));
        vm.prank(agent);
        assertTrue(mandate.openHedge(owner, hedgeId, venue, premium, maxPayout, MARKET, 0, ""));

        if (payout == 0 || payout > maxAllowed) {
            vm.prank(venue);
            vm.expectRevert(AwningMandate.InvalidPayout.selector);
            mandate.closeHedge(owner, hedgeId, AwningMandate.HedgeStatus.Paid, payout, bytes32(0));
        } else {
            // Venue needs `payout` USDC (already holds `premium`, mint difference if needed)
            if (payout > premium) usdc.mint(venue, payout - premium);
            vm.startPrank(venue);
            usdc.approve(address(mandate), payout);
            mandate.closeHedge(owner, hedgeId, AwningMandate.HedgeStatus.Paid, payout, bytes32(0));
            vm.stopPrank();
            assertEq(mandate.balanceOf(owner), payout);
        }
    }

    /// @dev Regression property for commit 631fae3:
    /// `claimUnresolved` reverts at or before `resolveBy` and strictly succeeds after `resolveBy`,
    /// releasing `locked` and `exposure` and conserving pool books.
    function testFuzz_claimUnresolvedBoundary(
        uint96 poolSeed,
        uint96 premium,
        uint96 payout,
        uint32 takeWindow,
        uint32 resolveWindow,
        uint32 offset
    ) public {
        poolSeed = uint96(bound(poolSeed, 2_000e6, 10_000_000e6));
        payout = uint96(bound(payout, 2, (uint256(poolSeed) * 5_000) / 10_000));
        premium = uint96(bound(premium, 1, payout - 1));
        takeWindow = uint32(bound(takeWindow, 60, 1 days));
        resolveWindow = uint32(bound(resolveWindow, 60, 7 days));
        offset = uint32(bound(offset, 0, resolveWindow + 7 days));

        _seedPool(poolSeed);
        _fundOwner(owner, agent, premium);

        uint64 takeBy = uint64(block.timestamp + takeWindow);
        uint64 resolveBy = uint64(uint256(takeBy) + resolveWindow);
        bytes32 hedgeId = keccak256(abi.encode("unresolved", poolSeed, premium, payout));

        vm.prank(underwriter);
        pool.offer(hedgeId, owner, premium, payout, MARKET, takeBy, resolveBy);

        vm.prank(agent);
        assertTrue(mandate.openHedge(owner, hedgeId, address(pool), premium, payout, MARKET, 0, ""));

        uint256 targetTime = uint256(takeBy) + offset;
        vm.warp(targetTime);

        if (targetTime <= resolveBy) {
            vm.expectRevert(AwningPool.StillOpen.selector);
            pool.claimUnresolved(hedgeId);
        } else {
            pool.claimUnresolved(hedgeId);
            assertEq(mandate.balanceOf(owner), payout);
            assertEq(pool.locked(), 0);
            assertEq(pool.exposure(MARKET), 0);
            assertEq(pool.totalAssets(), poolSeed + premium - payout);
        }
    }
}
