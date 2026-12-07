// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { AbstractCumulativeIndex } from "../../../oracles/cumulativeIndex/AbstractCumulativeIndex.sol";
import { Market, MarketParams, IMorpho, IIrm } from "../../../v1.1/oracles/cumulativeIndex/AbstractCumulativeIndexMorpho.sol";
import { IPokeable } from "../../../interfaces/External.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title CumulativeIndexBorrowMorphoBlend
/// @notice Cumulative oracle blending the borrow-index GROWTH of three Morpho Blue markets,
///         borrow-weighted with immutable caps on the non-deepest members. Exposes a chained
///         composite index: a stored checkpoint (composite level, per-member index anchors,
///         weights) that every read projects forward live.
///
/// @dev Design constraints:
///
///      Growths, never levels. A weighted average of index LEVELS is non-monotone under flow
///      between markets; the composite instead accrues by `Σ wᵢ · liveIᵢ/anchorIᵢ`, so only
///      genuine interest accrual moves it.
///
///      Poke-invariance (SwapCore precondition). `getCumulativeIndex()` computes the live
///      composite entirely in the view; `poke()` re-anchors the checkpoint to that same live
///      value (identical code path, single final divide), so the read is bit-identical across
///      a poke. Weights re-anchored at poke N apply to the interval [N, N+1] —
///      start-of-interval sampling: inflated borrow only earns weight against growth accrued
///      while the position is still held.
///
///      Ungated permissionless poke. A successful poke never moves the value, only refreshes
///      weights to the same-block borrow distribution; anyone can immediately re-poke, which
///      is the defense that unwinds a flash inflate-poke-deflate. (OraclePokeLib separately
///      rate-limits SwapCore-initiated pokes; direct pokes are not limited.)
///
///      Caps. Members 1 and 2 are capped at immutable WAD fractions sized to their share of
///      real third-party depth; member 0 (the deepest market) is uncapped and absorbs all
///      excess weight. This pins purchasable influence (borrow volume, mintable via
///      self-funded supply/borrow loops) to attack cost (third-party supply, real).
///      `cap1 + cap2 < 1e18` guarantees member 0 always carries weight.
///
///      Member status is two-tier. Unknowable state (Morpho/IRM call reverts, non-existent
///      market, failed projection, out-of-range index) fails closed: reads return (0,false)
///      and poke reverts while the member is weighted — transient failures heal on retry with
///      the checkpoint untouched. A readable but below-floor member (borrow side wound down
///      to dust; see AbstractCumulativeIndexMorpho.minAssets) never invalidates the read:
///      while it still carries weight, every read credits its interval growth 1 (the true
///      accrual is unknowable once the share ratio resets; undervaluation bounded by
///      wᵢ·rateᵢ·Δt since the last poke), and the next poke crystallizes that same value and
///      drops its weight to 0 until it is healthy at a later poke. Validity is thus
///      poke-invariant as well as value — required because SwapCore-initiated pokes are
///      rate-limited (OraclePokeLib) and not guaranteed to precede a settlement read.
///      Weight-0 members are never queried on reads, so an exited member cannot brick the
///      blend. Member 0 is the uncapped anchor and must always be healthy; any other state
///      hard-fails into the standard dead-reference wind-down (E606 → grace adjudication).
///
///      Anchor freshness invariant: a nonzero weight is only ever stored by a poke that
///      re-anchored that member's stored index in the same transaction, so growth is never
///      measured against a stale anchor after re-entry.
///
///      Rounding: the composite floors once per poke (single final divide), a strictly
///      downward bias < 1 wei per poke on a ~1e27 level — non-compounding in relative terms
///      and orders below Morpho's own share-rounding drift. Downstream RateIndexLib
///      monotone-clamps any sub-wei dip, as it does for the single-market adapter.
///
///      Reentrancy: all external calls are interface-view (STATICCALL); no guard needed.
contract CumulativeIndexBorrowMorphoBlend is AbstractCumulativeIndex, IPokeable {
    uint256 private constant VIRTUAL_ASSETS = 1;
    uint256 private constant VIRTUAL_SHARES = 1e6;
    uint256 private constant WAD = 1e18;
    uint256 private constant RAY = 1e27;

    enum MemberStatus {
        Healthy,
        BelowFloor,
        Unknowable
    }

    IMorpho public immutable morpho;
    /// @notice Member 0: the deepest market — uncapped anchor, must always be healthy.
    bytes32 public immutable marketId0;
    bytes32 public immutable marketId1;
    bytes32 public immutable marketId2;
    /// @notice Weight caps (WAD fractions) for members 1 and 2. Immutable by design:
    ///         adjustability would be an admin attack surface; to re-size, redeploy.
    uint64 public immutable cap1;
    uint64 public immutable cap2;
    /// @notice Shared exposure floors (loan-token homogeneity is enforced at construction);
    ///         same dust/epoch semantics as AbstractCumulativeIndexMorpho.minAssets.
    uint256 public immutable minAssets;
    uint256 public immutable minShares;

    struct MemberState {
        uint192 storedIndex;
        uint64 weightWad;
    }

    MemberState[3] private _members;
    uint192 private _compositeC;
    uint64 public lastRebase;

    event Rebased(uint256 compositeC, uint256[3] liveIndices, uint64[3] weightsWad, uint256[3] borrowAssetsRaw);

    error InvalidMorpho();
    error InvalidMarketId();
    error InvalidCaps();
    error InvalidFloors();
    error SeedMemberInvalid(uint256 memberIndex);
    error MixedLoanTokens();
    error MemberInvalid(uint256 memberIndex);
    error CompositeOverflow();

    constructor(
        address _morpho,
        bytes32 _id0,
        bytes32 _id1,
        bytes32 _id2,
        uint256 _minAssets,
        uint256 _minShares,
        uint256 _cap1,
        uint256 _cap2,
        string memory description_
    ) AbstractCumulativeIndex(description_) {
        if (_morpho == address(0)) revert InvalidMorpho();
        if (_id0 == bytes32(0) || _id1 == bytes32(0) || _id2 == bytes32(0)) revert InvalidMarketId();
        if (_id0 == _id1 || _id0 == _id2 || _id1 == _id2) revert InvalidMarketId();
        // Strict sum bound keeps member 0's weight positive forever. cap == 0 is allowed
        // (permanently sidelines a member).
        if (_cap1 + _cap2 >= WAD) revert InvalidCaps();
        if (_minAssets == 0 || _minShares < VIRTUAL_SHARES) revert InvalidFloors();

        morpho = IMorpho(_morpho);
        marketId0 = _id0;
        marketId1 = _id1;
        marketId2 = _id2;
        cap1 = uint64(_cap1);
        cap2 = uint64(_cap2);
        minAssets = _minAssets;
        minShares = _minShares;

        // Seed the checkpoint: all members must be healthy at deploy, and share one loan
        // token — raw-borrow weighting and the shared floors are meaningless across
        // different token decimals/denominations.
        uint256[3] memory live;
        uint256[3] memory borrow;
        address loanToken;
        for (uint256 i; i < 3; ++i) {
            MemberStatus st;
            (live[i], borrow[i], st) = _readMember(_marketId(i));
            if (st != MemberStatus.Healthy) revert SeedMemberInvalid(i);
            address lt = morpho.idToMarketParams(_marketId(i)).loanToken;
            if (i == 0) loanToken = lt;
            else if (lt != loanToken) revert MixedLoanTokens();
        }
        (uint64 w0, uint64 w1, uint64 w2) = _computeWeights(borrow[0], borrow[1], borrow[2], true, true);

        _compositeC = uint192(RAY);
        lastRebase = uint64(block.timestamp);
        _members[0] = MemberState(uint192(live[0]), w0);
        _members[1] = MemberState(uint192(live[1]), w1);
        _members[2] = MemberState(uint192(live[2]), w2);
        emit Rebased(RAY, live, [w0, w1, w2], borrow);
    }

    /// @notice Live composite index: checkpoint level times the weighted live growth of each
    ///         weighted member since its anchor — the exact value `poke()` would crystallize
    ///         now. Fails closed if member 0 is not healthy or any weighted member is
    ///         unknowable; a weighted below-floor capped member reads at growth 1; weight-0
    ///         members are never queried.
    function getCumulativeIndex() external view returns (uint256 cumulativeIndex, bool isValid) {
        uint256 acc;
        for (uint256 i; i < 3; ++i) {
            MemberState memory ms = _members[i];
            if (ms.weightWad == 0) continue;
            (uint256 live, , MemberStatus st) = _readMember(_marketId(i));
            if (st == MemberStatus.Unknowable || (i == 0 && st != MemberStatus.Healthy)) return (0, false);
            acc += _growthTerm(ms.weightWad, live, ms.storedIndex, st);
        }
        uint256 level = Math.mulDiv(_compositeC, acc, WAD * RAY);
        return (level, level > 0);
    }

    /// @notice Value-continuous re-anchor: rolls the live composite into the checkpoint and
    ///         re-samples weights from same-block raw borrow assets (capped). Reverts if any
    ///         weighted member is unknowable, or member 0 is not healthy, leaving the
    ///         checkpoint untouched (OraclePokeLib swallows the revert and rolls back its
    ///         spacing window).
    function poke() external {
        uint256[3] memory live;
        uint256[3] memory borrow;
        MemberStatus[3] memory st;
        for (uint256 i; i < 3; ++i) {
            (live[i], borrow[i], st[i]) = _readMember(_marketId(i));
        }
        if (st[0] != MemberStatus.Healthy) revert MemberInvalid(0);

        uint256 acc;
        for (uint256 i; i < 3; ++i) {
            uint64 w = _members[i].weightWad;
            if (w == 0) continue;
            if (st[i] == MemberStatus.Unknowable) revert MemberInvalid(i);
            acc += _growthTerm(w, live[i], _members[i].storedIndex, st[i]);
        }
        uint256 newC = Math.mulDiv(_compositeC, acc, WAD * RAY);
        if (newC == 0 || newC > type(uint192).max) revert CompositeOverflow();

        (uint64 w0, uint64 w1, uint64 w2) = _computeWeights(
            borrow[0],
            borrow[1],
            borrow[2],
            st[1] == MemberStatus.Healthy,
            st[2] == MemberStatus.Healthy
        );

        _compositeC = uint192(newC);
        lastRebase = uint64(block.timestamp);
        uint64[3] memory weights = [w0, w1, w2];
        for (uint256 i; i < 3; ++i) {
            // Re-anchor every healthy member — including weight-0 ones, so a re-entering
            // member's growth is measured from re-entry, never across its exile.
            if (st[i] == MemberStatus.Healthy) _members[i].storedIndex = uint192(live[i]);
            _members[i].weightWad = weights[i];
        }
        emit Rebased(newC, live, weights, borrow);
    }

    /// @dev Informational; the composite is a growth factor seeded at exactly 1e27.
    function decimals() external pure returns (uint8) {
        return 27;
    }

    /// @notice Raw checkpoint level (RAY), for monitoring and downstream blend consumers.
    function compositeLevel() external view returns (uint256) {
        return _compositeC;
    }

    function memberState(uint256 i) external view returns (uint192 storedIndex, uint64 weightWad) {
        MemberState memory ms = _members[i];
        return (ms.storedIndex, ms.weightWad);
    }

    /// @inheritdoc AbstractCumulativeIndex
    function supportsInterface(bytes4 interfaceId) public view override returns (bool) {
        return interfaceId == type(IPokeable).interfaceId || super.supportsInterface(interfaceId);
    }

    /// @dev Weighted growth term of one member against its anchor. Shared by the read and
    ///      poke paths so they cannot diverge; a below-floor member still carrying weight is
    ///      credited growth 1 (its final interval). Precondition: `st` is not Unknowable.
    function _growthTerm(
        uint256 w,
        uint256 live,
        uint256 storedIndex,
        MemberStatus st
    ) private pure returns (uint256) {
        return st == MemberStatus.Healthy ? w * Math.mulDiv(live, RAY, storedIndex) : w * RAY;
    }

    /// @dev Per-member live read; replicates CumulativeIndexBorrowMorpho.getCumulativeIndex.
    ///      `borrowAssetsRaw` is the pre-projection total (weight source); it is meaningful
    ///      for Healthy and BelowFloor, zero for Unknowable.
    function _readMember(
        bytes32 id
    ) internal view returns (uint256 liveIndex, uint256 borrowAssetsRaw, MemberStatus status) {
        try morpho.market(id) returns (Market memory m) {
            if (m.lastUpdate == 0) return (0, 0, MemberStatus.Unknowable); // non-existent market

            uint256 borrowAssets = uint256(m.totalBorrowAssets);
            uint256 borrowShares = uint256(m.totalBorrowShares);
            if (borrowAssets < minAssets || borrowShares < minShares) {
                return (0, borrowAssets, MemberStatus.BelowFloor);
            }

            uint256 elapsed = block.timestamp - uint256(m.lastUpdate);
            uint256 projectedAssets = borrowAssets;
            if (elapsed > 0) {
                bool ok;
                (projectedAssets, ok) = _tryProject(id, borrowAssets, m, elapsed);
                if (!ok) return (0, borrowAssets, MemberStatus.Unknowable);
            }

            uint256 index = ((projectedAssets + VIRTUAL_ASSETS) * 1e27) / (borrowShares + VIRTUAL_SHARES);
            if (index == 0 || index > type(uint192).max) return (0, borrowAssets, MemberStatus.Unknowable);
            return (index, borrowAssets, MemberStatus.Healthy);
        } catch {
            return (0, 0, MemberStatus.Unknowable);
        }
    }

    /// @dev Replica of CumulativeIndexBorrowMorpho._tryProject, parameterized by market id.
    function _tryProject(
        bytes32 id,
        uint256 borrowAssets,
        Market memory m,
        uint256 elapsed
    ) private view returns (uint256, bool) {
        try morpho.idToMarketParams(id) returns (MarketParams memory params) {
            if (params.irm == address(0)) return (borrowAssets, true);
            try IIrm(params.irm).borrowRateView(params, m) returns (uint256 rate) {
                uint256 interest = (borrowAssets * _wTaylorCompounded(rate * elapsed)) / WAD;
                return (borrowAssets + interest, true);
            } catch {
                return (0, false);
            }
        } catch {
            return (0, false);
        }
    }

    /// @dev Borrow-share weights over healthy members, capped for members 1 and 2 with the
    ///      excess absorbed by member 0 as the exact WAD remainder (Σ weights == WAD always).
    ///      Precondition: member 0 is healthy, so `total >= minAssets >= 1`.
    function _computeWeights(
        uint256 b0,
        uint256 b1,
        uint256 b2,
        bool healthy1,
        bool healthy2
    ) private view returns (uint64 w0, uint64 w1, uint64 w2) {
        uint256 total = b0 + (healthy1 ? b1 : 0) + (healthy2 ? b2 : 0);
        w1 = healthy1 ? uint64(Math.min(Math.mulDiv(b1, WAD, total), cap1)) : 0;
        w2 = healthy2 ? uint64(Math.min(Math.mulDiv(b2, WAD, total), cap2)) : 0;
        w0 = uint64(WAD) - w1 - w2;
    }

    function _marketId(uint256 i) private view returns (bytes32) {
        if (i == 0) return marketId0;
        return i == 1 ? marketId1 : marketId2;
    }

    /// @dev 3-term Taylor series approximation of e^x - 1, matching Morpho's MathLib.
    function _wTaylorCompounded(uint256 x) private pure returns (uint256) {
        uint256 firstTerm = x;
        uint256 secondTerm = (x * x) / 2 / WAD;
        uint256 thirdTerm = (secondTerm * x) / 3 / WAD;
        return firstTerm + secondTerm + thirdTerm;
    }
}
