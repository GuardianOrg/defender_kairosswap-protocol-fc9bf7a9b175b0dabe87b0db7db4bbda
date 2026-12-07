// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "../base/BaseTest.sol";
import { CumulativeIndexBorrowMorphoBlend } from "../../contracts/dev/oracles/cumulativeIndex/CumulativeIndexBorrowMorphoBlend.sol";
import {
    Market as MorphoMarket,
    MarketParams as MorphoMarketParams
} from "../../contracts/v1.1/oracles/cumulativeIndex/AbstractCumulativeIndexMorpho.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev Three-market variant of the transient-floor fixture: the attacker owns the entire
///      borrow side of the THIN member (member 2) and repays/reborrows it within one tx,
///      exactly as in ZZTransientMorphoFloorFallback. Members 0/1 are healthy bystanders.
contract TransientMorphoBlendMarkets {
    IERC20 public immutable loanToken;

    mapping(bytes32 => MorphoMarket) private marketState;
    mapping(bytes32 => MorphoMarketParams) private marketParamsMap;
    mapping(bytes32 => mapping(address => uint128)) public borrowShares;

    constructor(IERC20 _loanToken, address irm, bytes32[3] memory ids) {
        loanToken = _loanToken;
        for (uint256 i; i < 3; ++i) {
            marketParamsMap[ids[i]] = MorphoMarketParams({
                loanToken: address(_loanToken),
                collateralToken: address(0xC011A7),
                oracle: address(0x0A11CE),
                irm: irm,
                lltv: 0.86e18
            });
        }
    }

    function market(bytes32 id) external view returns (MorphoMarket memory) {
        return marketState[id];
    }

    function idToMarketParams(bytes32 id) external view returns (MorphoMarketParams memory) {
        return marketParamsMap[id];
    }

    function initializeMarket(bytes32 id, address borrower, uint128 assets, uint128 shares) external {
        marketState[id] = MorphoMarket({
            totalSupplyAssets: assets,
            totalSupplyShares: shares,
            totalBorrowAssets: assets,
            totalBorrowShares: shares,
            lastUpdate: uint128(block.timestamp),
            fee: 0
        });
        borrowShares[id][borrower] = shares;
    }

    function previewRepayAssets(bytes32 id, uint128 shares) public view returns (uint128) {
        uint256 numerator = uint256(shares) * (uint256(marketState[id].totalBorrowAssets) + 1);
        uint256 denominator = uint256(marketState[id].totalBorrowShares) + 1e6;
        return uint128((numerator + denominator - 1) / denominator);
    }

    function repayShares(bytes32 id, address borrower, uint128 shares) external returns (uint128 assets) {
        require(shares != 0 && shares < borrowShares[id][borrower], "bad repay shares");
        assets = previewRepayAssets(id, shares);
        require(loanToken.transferFrom(msg.sender, address(this), assets), "repay transfer");

        borrowShares[id][borrower] -= shares;
        marketState[id].totalBorrowAssets -= assets;
        marketState[id].totalBorrowShares -= shares;
        marketState[id].lastUpdate = uint128(block.timestamp);
    }

    function borrowAssets(bytes32 id, uint128 assets) external returns (uint128 shares) {
        uint256 numerator = uint256(assets) * (uint256(marketState[id].totalBorrowShares) + 1e6);
        uint256 denominator = uint256(marketState[id].totalBorrowAssets) + 1;
        shares = uint128((numerator + denominator - 1) / denominator);

        borrowShares[id][msg.sender] += shares;
        marketState[id].totalBorrowAssets += assets;
        marketState[id].totalBorrowShares += shares;
        marketState[id].lastUpdate = uint128(block.timestamp);
        require(loanToken.transfer(msg.sender, assets), "borrow transfer");
    }
}

contract ZeroRateBlendIrm {
    function borrowRateView(MorphoMarketParams memory, MorphoMarket memory) external pure returns (uint256) {
        return 0;
    }
}

/// @dev Same one-transaction repay -> settle -> reborrow sequence as the single-adapter PoC,
///      but against the blend composite via its thin member.
contract BlendMemberFloorSettlementCaller {
    TransientMorphoBlendMarkets public immutable morpho;
    CumulativeIndexBorrowMorphoBlend public immutable referenceOracle;
    SwapCore public immutable core;
    IERC20 public immutable loanToken;
    bytes32 public immutable thinMemberId;

    constructor(
        TransientMorphoBlendMarkets _morpho,
        CumulativeIndexBorrowMorphoBlend _referenceOracle,
        SwapCore _core,
        IERC20 _loanToken,
        bytes32 _thinMemberId
    ) {
        morpho = _morpho;
        referenceOracle = _referenceOracle;
        core = _core;
        loanToken = _loanToken;
        thinMemberId = _thinMemberId;
        _loanToken.approve(address(_morpho), type(uint256).max);
    }

    bool public validDuringFloorBreach;

    function settleThroughTransientFloor(bytes32 swapId, uint128 sharesToRepay) external {
        (, bool validBefore) = referenceOracle.getCumulativeIndex();
        require(validBefore, "source must start valid");

        uint128 repaidAssets = morpho.repayShares(thinMemberId, address(this), sharesToRepay);
        (, validDuringFloorBreach) = referenceOracle.getCumulativeIndex();

        bytes32[] memory ids = new bytes32[](1);
        ids[0] = swapId;
        core.makePayment(ids);

        morpho.borrowAssets(thinMemberId, repaidAssets);
    }
}

contract TransientBlendMemberFloorFallbackTest is BaseTest {
    bytes32 internal constant ID0 = keccak256("blend member 0 (deep)");
    bytes32 internal constant ID1 = keccak256("blend member 1");
    bytes32 internal constant ID2 = keccak256("blend member 2 (thin)");
    uint32 internal constant TERM = 90 days;
    uint32 internal constant BUCKET_INTERVAL = 15 days;
    uint128 internal constant B0 = 300_000_000e6;
    uint128 internal constant B1 = 100_000_000e6;
    uint128 internal constant B2 = 24_000_000e6;
    uint128 internal constant S0 = 300_000_000e12;
    uint128 internal constant S1 = 100_000_000e12;
    uint128 internal constant S2 = 24_000_000e12;
    uint128 internal constant DUST_SHARES = 500_000_000_000;
    uint128 internal constant REPAY_SHARES = S2 - DUST_SHARES;
    uint256 internal constant NOTIONAL = 1_000_000_000e6;
    uint256 internal constant LP_COLLATERAL = 20_000_000e6;

    TransientMorphoBlendMarkets internal morpho;
    CumulativeIndexBorrowMorphoBlend internal composite;
    BlendMemberFloorSettlementCaller internal attacker;
    bytes32 internal blendFixedId;
    bytes32 internal blendFloatingId;

    function setUp() public override {
        super.setUp();
        vm.warp(1_800_000_000);

        ZeroRateBlendIrm irm = new ZeroRateBlendIrm();
        morpho = new TransientMorphoBlendMarkets(IERC20(address(token)), address(irm), [ID0, ID1, ID2]);
        morpho.initializeMarket(ID0, address(0xB0B0), B0, S0);
        morpho.initializeMarket(ID1, address(0xB1B1), B1, S1);

        composite = _deployCompositePlaceholder(); // attacker address needed first — see below
    }

    /// @dev The attacker must own member 2's borrow side, but the attacker contract needs the
    ///      composite address; break the cycle by initializing member 2 to the attacker after
    ///      both are deployed.
    function _deployCompositePlaceholder() internal returns (CumulativeIndexBorrowMorphoBlend c) {
        // Temporarily seed member 2 with a bystander so the composite constructor sees it healthy.
        morpho.initializeMarket(ID2, address(0xDEAD), B2, S2);
        c = new CumulativeIndexBorrowMorphoBlend(
            address(morpho), ID0, ID1, ID2, 1e6, 1e12, 0.26e18, 0.06e18, "blend composite"
        );
        attacker = new BlendMemberFloorSettlementCaller(morpho, c, swapCore, IERC20(address(token)), ID2);
        // Re-point member 2's borrow position at the attacker (same totals, same block).
        morpho.initializeMarket(ID2, address(attacker), B2, S2);

        riskPremiumOracle.setValue(0);
        (blendFixedId, blendFloatingId) = swapCore.createMarket(
            address(c),
            address(baseSwapRateOracle),
            address(floatingBaseSwapRateOracle),
            address(token),
            DEFAULT_LIQ_THRESHOLD,
            TERM,
            0,
            DEFAULT_KINK_UTIL,
            0,
            true,
            0,
            DEFAULT_LIQ_INCENTIVE,
            DEFAULT_NUM_BUCKETS,
            BUCKET_INTERVAL,
            address(riskPremiumOracle),
            address(riskPremiumOracle),
            false,
            1,
            Types.RateConvention.Cumulative,
            0, // buyRateLimitWad
            false, // capEarlyExitGain
            address(0),
            0,
            type(uint256).max
        );
        _supplyCollateral(lp1, blendFloatingId, LP_COLLATERAL);
    }

    function _entryTimestamp(bytes32 swapId) internal view returns (uint256 entryTs) {
        (, , , , , , , , entryTs, , , , , ) = swapCore.swapPositions(swapId);
    }

    function _isTerminated(bytes32 marketId) internal view returns (bool terminated) {
        (, , , , , , , , , , , , , , , , terminated, , , , , ) = swapCore.markets(marketId);
    }

    function _hasFallbackEvent(bytes32 swapId) internal returns (bool) {
        bytes32 signature = keccak256("ExpiryIndexExtrapolated(bytes32,address,uint256,uint256,uint256)");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].topics.length >= 2 && logs[i].topics[0] == signature && logs[i].topics[1] == swapId) {
                return true;
            }
        }
        return false;
    }

    function test_transientThinMemberRepay_adjudicationHealsViaGracefulExit() public {
        _mintAndApprove(buyer1, NOTIONAL);
        vm.prank(buyer1);
        bytes32 swapId = swapCore.buySwap(
            blendFloatingId,
            NOTIONAL,
            address(attacker),
            type(int256).max,
            0,
            type(uint256).max
        );
        uint256 expiry = _entryTimestamp(swapId) + TERM;

        // Healthy pre-expiry snapshot, then the same recording drought as the single-adapter PoC.
        vm.warp(expiry - 1 days);
        swapCore.updateMarketRateIndex(blendFloatingId);

        vm.warp(expiry + admin.settlementGracePeriodSec() + 1);
        uint128 temporaryRepayment = morpho.previewRepayAssets(ID2, REPAY_SHARES);
        token.mint(address(attacker), temporaryRepayment);
        vm.recordLogs();
        attacker.settleThroughTransientFloor(swapId, REPAY_SHARES);

        // The composite reads valid straight through the floor breach (the thin member is
        // credited growth 1 on the read); the adjudication retry's poke then exiles it
        // value-continuously and settlement resolves on REAL data — no stale
        // extrapolation, no termination.
        assertTrue(attacker.validDuringFloorBreach(), "composite valid through the breach, before any poke");
        assertFalse(_hasFallbackEvent(swapId), "no extrapolation fallback: real data throughout");
        assertFalse(_isTerminated(blendFloatingId), "settling market not terminated");
        assertFalse(_isTerminated(blendFixedId), "paired market not terminated");
        (, uint64 w2) = composite.memberState(2);
        assertEq(w2, 0, "thin member exiled by the settlement-path poke");
        (, bool validAfterExile) = composite.getCumulativeIndex();
        assertTrue(validAfterExile, "composite reads valid post-exile despite the attacker's floor crossing");
        assertGt(swapCore.settlementPayouts(swapId), 0, "settlement completed on real data");
    }
}
