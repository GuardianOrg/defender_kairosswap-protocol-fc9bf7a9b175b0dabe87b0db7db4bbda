// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { RateUpDown, IAaveIndexSource, IProtocolAdmin } from "../../contracts/updown/RateUpDown.sol";
import { ICumulativeRateOracle } from "../../contracts/interfaces/External.sol";
import { IAavePool } from "../../contracts/oracles/cumulativeIndex/CumulativeIndexBorrowAave.sol";

/// @dev The round open for betting at `ts` (RateUpDown.openRound), computed here so a vm.prank before `bet` is not
///      spent on a call to the market.
function openRoundAt(uint256 ts) pure returns (uint256 t) {
    t = ts - (ts % 1 days) + 12 hours;
    if (t <= ts) t += 1 days;
}

/// @dev The Aave V3 Pool entry point the gas profile uses to push the borrow rate down every hour.
interface IAaveSupply {
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
}

/// @dev Reads a slot nothing writes: cold on every call under `forge test --isolate`, warm on a repeat without it.
contract IsolationProbe {
    event Probed(uint256 value);

    function probe() external {
        uint256 v;
        assembly ("memory-safe") {
            v := sload(0xC01D)
        }
        emit Probed(v);
    }
}

/**
 * @notice Mainnet-fork checks for the two launch markets (deploy/updown) against the live Aave V3 USDC and USDT
 *         borrow-index adapters, the Aave V3 Core pool and its rate strategy, and real USDC and USDT. Self-skips
 *         without an RPC (CI sets none) and on any chain but Ethereum mainnet:
 *
 *         MAINNET_FORK_RPC_URL=<mainnet rpc> [MAINNET_FORK_BLOCK=<n>] \
 *           forge test --match-contract RateUpDownMainnetFork --isolate -vv
 *
 *         (Not FORK_RPC_URL: elsewhere in this repo that one points at Base.) `--isolate` runs every call as its own
 *         transaction, so accounts and slots are billed cold as on mainnet; the gas profiles skip themselves without
 *         it (tasks/lessons.md: never size gas from plain `forge test`). The other tests pass either way.
 *
 *         What the unit mocks cannot answer:
 *         - the live pool and strategy answer RateUpDown's curve lookup (RESERVE_INTEREST_RATE_STRATEGY() first, then
 *           getReserveData), so a checkCurve deploy succeeds and no checkpoint flags a false curve change;
 *         - with the keeper absent for most hours, the bets and claims users make anyway (courtesy bets included) record every
 *           checkpoint on the real adapters, and the round resolves on all 48 hourly rates (self-healing); a later
 *           hour nobody touches has its two hours filled from the two-hour average, and the round still settles;
 *         - a round driven only by `poke()`, the keeper lambda's call, records all 49 checkpoints and settles itself;
 *           when the keeper misses T + 48h, the next hour's poke records the closing checkpoint and settles in one call;
 *         - USDT's bool-less approve/transfer escrow and refund exactly;
 *         - the live Admin answers PROTOCOL_MULTISIG(), and the gas profile's fees, if any round was decisive, are
 *           withdrawn to it (the log says when every round tied);
 *         - what each kind of call costs, with Aave's borrow rate pushed down every hour by a real `supply` (falling
 *           rates are the worst case for the median's insertion sort).
 *         Outside the gas profiles time only moves by warping, so Aave's projected index grows at the fork block's
 *         rate: hourly rates differ by far less than TIE_BAND and a complete round ties.
 *
 *         Gas per transaction (gasTotalUsed, 21k intrinsic included; `--isolate`; rates falling every hour; both days
 *         of every settled round complete), from test_fork_gasProfile* on a real mainnet RPC (2026-10-12, Aave V3 USDC
 *         and USDT reserves at kink 94%), with the gap fill and checkpoint links in. A bet never settles anything, so a
 *         round's first bet costs about what any bet does. Settlement reads only RateUpDown's own storage, so its cost
 *         does not depend on the fork block. Every poke runs dueRound(), which reads up to 7 round slots cold (2.1k
 *         each) when none is due.
 *                                                                          USDC          USDT
 *           bet, records the hour's checkpoint                          163,929       160,237
 *           bet, nothing to record                                      100,392        96,700
 *           a round's first bet (starts it)                             161,315       157,623
 *           claim: records the checkpoint, settles its round, pays      426,887       427,685
 *           poke: checkpoint only (max)                                 101,781       101,781
 *           poke: settle only (max)                                     314,079       314,079
 *           poke: checkpoint + settle                                   371,266       371,266
 *           poke: nothing to do                                          38,065        38,065
 */
contract RateUpDownMainnetForkTest is Test {
    using SafeERC20 for IERC20;

    // The adapters the deploy script reads (RATE_UPDOWN_MARKETS.*.mainnetSource; never the *_legacy_* records),
    // loaded from these records in setUp so a redeployed adapter is tested the moment its record changes.
    string internal constant USDC_INDEX_RECORD =
        "deployments/mainnet/CumulativeIndexBorrowAave_aave_v3_usdc_borrow.json";
    string internal constant USDT_INDEX_RECORD =
        "deployments/mainnet/CumulativeIndexBorrowAave_aave_v3_usdt_borrow.json";
    // The protocol's Admin (0x270C1E07Bb33a57B2081012DeB9ba00b40268999): fees go to its PROTOCOL_MULTISIG().
    string internal constant ADMIN_RECORD = "deployments/mainnet/Admin.json";
    // @bgd-labs/aave-address-book AaveV3Ethereum (the script reads the same package)
    address internal constant POOL = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;
    address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant USDT = 0xdAC17F958D2ee523a2206206994597C13D831ec7;

    // Launch settings (scripts/rateUpDownDeploy.ts). Both tokens have 6 decimals.
    uint256 internal constant FEE_BPS = 300;
    uint256 internal constant MAX_PER_SIDE = 5_000e6;
    uint256 internal constant MIN_BET = 1e6;
    /// @dev The team's courtesy bet on each side of a round (deploy NEXT STEPS): ordinary bets, nothing privileged.
    uint256 internal constant COURTESY = 50e6;

    uint256 internal constant STAKE = 100e6;
    uint256 internal constant SMALL_BET = 10e6;
    uint256 internal constant FUNDS = 1_000e6;
    uint256 internal constant WAD = 1e18;
    uint256 internal constant YEAR = 365 days;
    uint256 internal constant TIE_BAND = 1e14; // RateUpDown.TIE_BAND
    /// @dev EIP-7825 per-transaction gas cap: a call above it cannot be included in a block at all.
    uint256 internal constant TX_GAS_CAP = 1 << 24;

    /// @dev Gas profile: the hours of checkpoints it writes (r0 .. r0 + 145h), and the Aave supply after each one. The
    ///      floor keeps each hour's drop well above the few-1e10 WAD wobble that uneven checkpoint spacing adds to a
    ///      compounding index's simple hourly rate (100k cuts a ~5% rate by ~1e12, 10k by ~1e11).
    uint256 internal constant GAS_HOURS = 146;
    uint256 internal constant SUPPLY_STEP = 100_000e6;
    uint256 internal constant MIN_SUPPLY_STEP = 10_000e6;

    struct GasReport {
        uint256 betRecords; // bet that records the hour's checkpoint
        uint256 betPlain; // bet with nothing to record
        uint256 firstBet; // a round's first bet: starts it, nothing to record
        uint256 claimSettles; // claim that records the checkpoint, settles its round and pays
        uint256 pokeCheckpoint; // poke, checkpoint only (max over the run)
        uint256 pokeSettle; // poke, settle only
        uint256 pokeBoth; // poke, checkpoint + settle
        uint256 pokeNoop; // poke with nothing to do
    }

    bool internal forkReady;
    address internal usdcIndex;
    address internal usdtIndex;
    IProtocolAdmin internal admin;
    address internal owner = makeAddr("owner");
    address internal team = makeAddr("team");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal supplier = makeAddr("aaveSupplier");
    uint256 internal supplyStep;

    function setUp() public {
        string memory rpc = vm.envOr("MAINNET_FORK_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 forkBlock = vm.envOr("MAINNET_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, forkBlock);
        if (block.chainid != 1) {
            console.log("MAINNET_FORK_RPC_URL serves chain", block.chainid, "not Ethereum mainnet: skipping");
            return;
        }
        usdcIndex = _recordAddress(USDC_INDEX_RECORD);
        usdtIndex = _recordAddress(USDT_INDEX_RECORD);
        admin = IProtocolAdmin(_recordAddress(ADMIN_RECORD));
        forkReady = true;
    }

    modifier onFork() {
        if (!forkReady) {
            vm.skip(true);
            return;
        }
        _;
    }

    /// @dev The deploy script's preflight and RateUpDown's constructor on both markets: each adapter tracks its reserve
    ///      of the Core pool, and the live curve reads through RateUpDown's own lookup.
    function test_fork_bothMarketsReadTheLiveCurve() public onFork {
        _assertCurveWired(_deploy(USDC, usdcIndex), USDC, usdcIndex);
        _assertCurveWired(_deploy(USDT, usdtIndex), USDT, usdtIndex);
    }

    function test_fork_usdcRoundByPokeOnly() public onFork {
        _roundByPokeOnly(USDC, usdcIndex);
    }

    function test_fork_usdtRoundByPokeOnly() public onFork {
        _roundByPokeOnly(USDT, usdtIndex);
    }

    function test_fork_usdcRoundSelfHealsWithoutKeeper() public onFork {
        _roundSelfHeals(USDC, usdcIndex);
    }

    function test_fork_usdtRoundSelfHealsWithoutKeeper() public onFork {
        _roundSelfHeals(USDT, usdtIndex);
    }

    function test_fork_usdcMissedClosingCheckpointSettlesNextHour() public onFork {
        _missedClosingCheckpoint(USDC, usdcIndex);
    }

    function test_fork_gasProfileUsdc() public onFork {
        _gasProfile(USDC, usdcIndex);
    }

    function test_fork_gasProfileUsdt() public onFork {
        _gasProfile(USDT, usdtIndex);
    }

    // ── Scenarios ────────────────────────────────────────────────────

    /// @dev The keeper lambda's view of a round: only `poke()`, every 15 minutes. Each hour's first run records the
    ///      checkpoint, the second is a no-op, and the first run after Day 2's last window settles the round.
    function _roundByPokeOnly(address token, address index) internal {
        (RateUpDown market, IERC20 tkn, uint256 t) = _openWithTwoStakes(token, index);
        for (uint256 k = 0; k <= 48; k++) {
            uint256 at = t + k * 1 hours + 5 minutes;
            vm.warp(at);
            assertTrue(market.checkpointDue(), "checkpoint due");
            assertEq(market.dueRound(), 0, "nothing to settle yet");
            (bool checkpointed, uint256 settled) = market.poke();
            assertTrue(checkpointed, "poke recorded the hour");
            assertEq(settled, 0);
            _assertCheckpoint(market, t + k * 1 hours, at);
            vm.warp(at + 15 minutes); // the next keeper run, still inside the window
            (checkpointed, settled) = market.poke();
            assertFalse(checkpointed, "hour already recorded");
            assertEq(settled, 0);
        }

        vm.warp(t + 2 days + 20 minutes + 1);
        assertFalse(market.checkpointDue(), "window closed");
        assertEq(market.dueRound(), t, "round due");
        (bool cp, uint256 settledRound) = market.poke();
        assertFalse(cp);
        assertEq(settledRound, t, "poke settled the round");
        assertEq(market.dueRound(), 0, "nothing due after settling");
        _assertCompleteTie(market, t);

        _claimRefund(market, tkn, alice, t, STAKE);
        _claimRefund(market, tkn, bob, t, STAKE);
        _claimRefund(market, tkn, team, t, 2 * COURTESY);
        assertEq(market.feesAccrued(), 0);
        assertEq(tkn.balanceOf(address(market)), 0, "nothing left once everyone has claimed");
    }

    /// @dev The keeper misses T + 48h: at 12:21 the round has no closing checkpoint, so nothing is due and poke settles
    ///      nothing. The keeper's next run, two minutes into the next hour, records it and settles the round.
    function _missedClosingCheckpoint(address token, address index) internal {
        (RateUpDown market, IERC20 tkn, uint256 t) = _openWithTwoStakes(token, index);
        for (uint256 k = 0; k < 48; k++) {
            uint256 at = t + k * 1 hours + 5 minutes;
            vm.warp(at);
            (bool checkpointed, ) = market.poke();
            assertTrue(checkpointed, "poke recorded the hour");
        }
        vm.warp(t + 2 days + 21 minutes);
        assertEq(market.dueRound(), 0, "waiting for the closing checkpoint");
        (bool cp, uint256 settled) = market.poke();
        assertFalse(cp);
        assertEq(settled, 0);

        vm.warp(t + 2 days + 1 hours + 2 minutes);
        (cp, settled) = market.poke();
        assertTrue(cp, "recorded the closing checkpoint");
        assertEq(settled, t, "and settled the round in the same call");
        _assertCheckpoint(market, t + 49 hours, t + 2 days + 1 hours + 2 minutes);
        RateUpDown.Round memory r = market.getRound(t);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Tie), "flat fork rates tie");
        assertFalse(r.curveChanged, "live curve flagged as changed");
        assertEq(r.filled1, 0);
        assertEq(r.filled2, 1, "hour 47 spans T+47h .. T+49h");
        _claimRefund(market, tkn, alice, t, STAKE);
        _claimRefund(market, tkn, bob, t, STAKE);
        _claimRefund(market, tkn, team, t, 2 * COURTESY);
        assertEq(tkn.balanceOf(address(market)), 0);
    }

    /// @dev The keeper runs only every sixth hour. Every other hour is recorded by what users do anyway, inside the
    ///      hour's checkpoint window: bets on the rounds open meanwhile, the team's courtesy bets, and claims.
    ///      Round t resolves on all 48 hourly rates. Then one hour of round t + 1 day's Day 2 goes untouched by anyone:
    ///      the two hours around the missing checkpoint take their two-hour average, and the round still ties.
    function _roundSelfHeals(address token, address index) internal {
        (RateUpDown market, IERC20 tkn, uint256 t) = _openWithTwoStakes(token, index);
        address[4] memory punters = [
            _funded(market, tkn, "punter0"),
            _funded(market, tkn, "punter1"),
            _funded(market, tkn, "punter2"),
            _funded(market, tkn, "punter3")
        ];
        uint256 deadHour = t + 60 hours; // inside round t + 1 day's Day 2, [t + 48h, t + 72h)

        for (uint256 k = 0; k <= 72; k++) {
            uint256 hour = t + k * 1 hours;
            if (hour == deadHour) continue;
            uint256 at;
            if (k % 6 == 0) {
                at = hour + 2 minutes;
                vm.warp(at);
                (bool checkpointed, uint256 settled) = market.poke();
                assertTrue(checkpointed, "keeper recorded the hour");
                assertEq(settled, 0);
            } else {
                at = hour + 10 minutes;
                vm.warp(at);
                assertTrue(market.checkpointDue(), "keeper absent: the hour is still open");
                if (k == 30) {
                    _courtesy(market); // on round t + 2 days
                } else if (k == 49) {
                    _claimRefund(market, tkn, alice, t, STAKE); // also settles round t
                } else if (k == 50) {
                    _claimRefund(market, tkn, bob, t, STAKE);
                } else {
                    vm.prank(punters[k % 4]);
                    market.bet(openRoundAt(block.timestamp), k % 2 == 0, SMALL_BET); // on whichever round is open: t + 1, 2, 3 days
                }
            }
            _assertCheckpoint(market, hour, at);
        }
        (uint40 deadTs, , , , ) = market.checkpoints(deadHour);
        assertEq(deadTs, 0, "nobody recorded the dead hour");
        _assertCompleteTie(market, t);

        // Round t + 1 day: Day 1 complete, Day 2's two hours around the dead hour filled from their average.
        uint256 t1 = t + 1 days;
        vm.warp(t1 + 2 days + 21 minutes);
        uint256[] memory rounds = new uint256[](1);
        rounds[0] = t1;
        for (uint256 i = 0; i < punters.length; i++) {
            RateUpDown.Stake memory s = market.stakeOf(t1, punters[i]);
            uint256 staked = uint256(s.up) + s.down;
            uint256 before = tkn.balanceOf(punters[i]);
            vm.prank(punters[i]);
            assertEq(market.claimMany(rounds), staked, "refund of the whole stake");
            assertEq(tkn.balanceOf(punters[i]) - before, staked);
        }
        RateUpDown.Round memory r = market.getRound(t1);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Tie), "a missed hour still settles: flat fork rates tie");
        assertEq(r.filled1, 0);
        assertEq(r.filled2, 2, "one missed checkpoint = two hours filled from their average");
        assertFalse(r.curveChanged);
        (, uint256 known, uint256 f1, uint256 f2, ) = market.hourlyRates(t1);
        assertEq(known, 48);
        assertEq(f1, 0);
        assertEq(f2, 2);
    }

    /// @dev Five rounds on one market, with Aave's borrow rate pushed down after every checkpoint, so every round
    ///      settles on 48 falling hourly rates. Each measured call is cold (`--isolate`):
    ///      - hour 1: the keeper's poke records the hour; later, R1's first bet (nothing to record), then an idle poke;
    ///      - hour 2: a bet records the checkpoint; a later bet has nothing to record;
    ///      - R0 settles by a poke after Day 2's last window; R1 by a poke that also records hour 73's checkpoint;
    ///      - R2 by its winner's claim, which also records hour 97's checkpoint;
    ///      - R3 and R4 wait past their settlement time (hours 121-144 go through checkpoint(), which settles nothing),
    ///        then two pokes settle R4 and R3. A bet never settles anything, so a round's first bet costs the same
    ///        however many rounds are waiting.
    function _gasProfile(address token, address index) internal {
        if (!_isolated()) {
            vm.skip(true, "gas profile needs --isolate: plain forge test bills warm accounts and slots");
            return;
        }
        (RateUpDown market, IERC20 tkn, uint256 r0) = _openWithTwoStakes(token, index);
        _prepareSupplier(token);
        address carol = _funded(market, tkn, "carol");
        address dave = _funded(market, tkn, "dave");
        address erin = _funded(market, tkn, "erin");
        GasReport memory g;

        g.pokeCheckpoint = _pokeHour(market, token, r0, 0);
        g.pokeCheckpoint = _max(g.pokeCheckpoint, _pokeHour(market, token, r0, 1));
        vm.warp(r0 + 1 hours + 30 minutes);
        vm.prank(carol);
        market.bet(openRoundAt(block.timestamp), true, STAKE); // R1's first bet
        g.firstBet = _gas();
        vm.warp(r0 + 1 hours + 40 minutes);
        market.poke();
        g.pokeNoop = _gas();

        vm.warp(r0 + 2 hours + 5 minutes);
        vm.prank(dave);
        market.bet(openRoundAt(block.timestamp), false, STAKE);
        g.betRecords = _gas();
        _assertCheckpoint(market, r0 + 2 hours, r0 + 2 hours + 5 minutes);
        _lowerRate(token);
        vm.warp(r0 + 2 hours + 30 minutes);
        vm.prank(erin);
        market.bet(openRoundAt(block.timestamp), false, STAKE);
        g.betPlain = _gas();

        for (uint256 k = 3; k <= 48; k++) {
            g.pokeCheckpoint = _max(g.pokeCheckpoint, _pokeHour(market, token, r0, k));
            if (k == 25) _betBothSides(market, r0 + 25 hours + 30 minutes); // R2
        }
        vm.warp(r0 + 2 days + 21 minutes);
        (bool checkpointed, uint256 settled) = market.poke();
        g.pokeSettle = _gas();
        assertFalse(checkpointed);
        assertEq(settled, r0, "R0 settled by the keeper");

        for (uint256 k = 49; k <= 72; k++) {
            g.pokeCheckpoint = _max(g.pokeCheckpoint, _pokeHour(market, token, r0, k));
            if (k == 49) _betBothSides(market, r0 + 49 hours + 30 minutes); // R3
        }
        vm.warp(r0 + 73 hours + 5 minutes);
        (checkpointed, settled) = market.poke();
        g.pokeBoth = _gas();
        assertTrue(checkpointed);
        assertEq(settled, r0 + 1 days, "R1 settled by the keeper");
        _lowerRate(token);

        for (uint256 k = 74; k <= 96; k++) {
            g.pokeCheckpoint = _max(g.pokeCheckpoint, _pokeHour(market, token, r0, k));
            if (k == 74) _betBothSides(market, r0 + 74 hours + 30 minutes); // R4
        }
        vm.warp(r0 + 97 hours + 5 minutes);
        vm.prank(alice);
        market.claim(r0 + 2 days);
        g.claimSettles = _gas();
        _assertCheckpoint(market, r0 + 97 hours, r0 + 97 hours + 5 minutes);
        _lowerRate(token);

        for (uint256 k = 98; k <= 120; k++) {
            g.pokeCheckpoint = _max(g.pokeCheckpoint, _pokeHour(market, token, r0, k));
        }
        for (uint256 k = 121; k <= 144; k++) {
            vm.warp(r0 + k * 1 hours + 30);
            market.checkpoint();
            _lowerRate(token);
        }
        vm.warp(r0 + 144 hours + 30 minutes);
        assertEq(market.dueRound(), r0 + 4 days, "R4 waiting");
        assertEq(uint8(market.getRound(r0 + 3 days).outcome), uint8(RateUpDown.Outcome.Pending), "R3 waiting");
        (, settled) = market.poke();
        g.pokeSettle = _max(g.pokeSettle, _gas());
        assertEq(settled, r0 + 4 days, "R4 settled by the keeper");
        (, settled) = market.poke();
        g.pokeSettle = _max(g.pokeSettle, _gas());
        assertEq(settled, r0 + 3 days, "R3 settled by the keeper");

        _assertRatesFall(market, r0, 144);
        for (uint256 i = 0; i <= 4; i++) _assertSettledOnFullDays(market, r0 + i * 1 days); // R3 and R4 included
        _logGas(g);
        assertLt(g.claimSettles, TX_GAS_CAP);
        assertLt(g.pokeBoth, TX_GAS_CAP);

        // The settled rounds' fees go to the protocol multisig, as the live Admin names it. Every round may tie (an
        // hourly drop of ~1e12 is well inside TIE_BAND over a day); then there is nothing to pay and Admin is not read.
        uint256 fees;
        for (uint256 i = 0; i <= 4; i++) fees += market.getRound(r0 + i * 1 days).fee;
        assertEq(market.feesAccrued(), fees, "fees are R0-R4's");
        address multisig = admin.PROTOCOL_MULTISIG();
        uint256 before = tkn.balanceOf(multisig);
        market.withdrawFees();
        assertEq(tkn.balanceOf(multisig) - before, fees, "fees paid to Admin.PROTOCOL_MULTISIG()");
        assertEq(market.feesAccrued(), 0);
        if (fees == 0) console.log("every round tied: no fees, so withdrawFees did not read Admin");
        else console.log("fees withdrawn to Admin.PROTOCOL_MULTISIG():", fees);
    }

    // ── Helpers ──────────────────────────────────────────────────────

    function _deploy(address token, address index) internal returns (RateUpDown) {
        return
            new RateUpDown(
                IERC20(token),
                ICumulativeRateOracle(index),
                true,
                FEE_BPS,
                admin,
                owner,
                MAX_PER_SIDE,
                MIN_BET
            );
    }

    /// @dev Deploys the market, places the team's courtesy bets (COURTESY on each side), and stakes alice Up and bob
    ///      Down on the open round `t`. `t` comes from `openRound()`, never from a block.timestamp expression, so via_ir cannot
    ///      rematerialize a warp target after the clock moves (tasks/lessons.md).
    function _openWithTwoStakes(
        address token,
        address index
    ) internal returns (RateUpDown market, IERC20 tkn, uint256 t) {
        market = _deploy(token, index);
        tkn = IERC20(token);
        _fund(market, tkn, team);
        _fund(market, tkn, alice);
        _fund(market, tkn, bob);
        t = market.openRound();
        _courtesy(market);
        vm.prank(alice);
        market.bet(openRoundAt(block.timestamp), true, STAKE);
        vm.prank(bob);
        market.bet(openRoundAt(block.timestamp), false, STAKE);
        RateUpDown.Round memory r = market.getRound(t);
        assertEq(r.poolUp, COURTESY + STAKE);
        assertEq(r.poolDown, COURTESY + STAKE);
    }

    /// @dev The team's courtesy liquidity: COURTESY Up and COURTESY Down on the open round, as two ordinary bets.
    function _courtesy(RateUpDown market) internal {
        vm.prank(team);
        market.bet(openRoundAt(block.timestamp), true, COURTESY);
        vm.prank(team);
        market.bet(openRoundAt(block.timestamp), false, COURTESY);
    }

    function _assertCurveWired(RateUpDown market, address token, address index) internal view {
        assertEq(IAaveIndexSource(index).asset(), token, "adapter asset");
        assertEq(IAaveIndexSource(index).aavePool(), POOL, "adapter pool");
        assertTrue(market.CHECK_CURVE());
        assertEq(address(market.ADMIN()), address(admin));
        assertTrue(admin.PROTOCOL_MULTISIG() != address(0), "Admin has no multisig");
        assertEq(address(market.AAVE_POOL()), POOL);
        assertEq(market.AAVE_ASSET(), token);
        (address strategy, bool v34, bytes memory curve) = _liveCurve(token);
        if (v34) console.log("rate strategy, via RESERVE_INTEREST_RATE_STRATEGY():", strategy);
        else console.log("rate strategy, via getReserveData (pool predates Aave V3.4):", strategy);
        assertTrue(market.curveHash() != bytes32(0), "live curve unreadable");
        assertEq(market.curveHash(), keccak256(curve), "curveHash is the live curve's");
        (uint256 kink, uint256 base, uint256 slope1, uint256 slope2) = abi.decode(
            curve,
            (uint256, uint256, uint256, uint256)
        );
        console.log("curve: kink, base rate (bp):", kink / 1e23, base / 1e23);
        console.log("       slope1, slope2 (bp):", slope1 / 1e23, slope2 / 1e23);
    }

    /// @dev The reserve's curve, looked up the way RateUpDown does it (_rateStrategy, _readCurve).
    function _liveCurve(address asset) internal view returns (address strategy, bool v34, bytes memory curve) {
        (bool ok, bytes memory data) = POOL.staticcall(abi.encodeWithSignature("RESERVE_INTEREST_RATE_STRATEGY()"));
        if (ok && data.length == 32) {
            uint256 word = abi.decode(data, (uint256));
            // casting to 'uint160' is safe because the upper 96 bits are checked to be zero
            // forge-lint: disable-next-line(unsafe-typecast)
            if (word != 0 && word >> 160 == 0) (strategy, v34) = (address(uint160(word)), true);
        }
        if (!v34) strategy = IAavePool(POOL).getReserveData(asset).interestRateStrategyAddress;
        assertTrue(strategy.code.length != 0, "no rate strategy");
        (ok, curve) = strategy.staticcall(abi.encodeWithSignature("getInterestRateData(address)", asset));
        assertTrue(ok && curve.length >= 128, "strategy does not answer getInterestRateData");
    }

    function _assertCheckpoint(RateUpDown market, uint256 hour, uint256 at) internal view {
        (uint40 ts, , bool curveChanged, , ) = market.checkpoints(hour);
        assertEq(ts, at, "checkpoint recorded by this call");
        assertFalse(curveChanged, "live curve flagged as changed");
    }

    function _assertCompleteTie(RateUpDown market, uint256 t) internal view {
        RateUpDown.Round memory r = market.getRound(t);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Tie), "flat rates and full days tie");
        assertFalse(r.curveChanged, "live curve flagged as changed");
        assertEq(r.filled1, 0);
        assertEq(r.filled2, 0);
        assertEq(r.fee, 0);
        _assertCompleteDays(market, t);
        console.log("median hourly borrow APR, Day 1 / Day 2 (bp):", r.median1 / 1e14, r.median2 / 1e14);
    }

    /// @dev Settled round t used all 48 hourly rates, each from its own hour, and both medians look like a real Aave
    ///      stablecoin borrow rate (WAD APR).
    function _assertCompleteDays(RateUpDown market, uint256 t) internal view {
        (, uint256 known, uint256 f1, uint256 f2, ) = market.hourlyRates(t);
        assertEq(known, 48, "all 48 hourly rates");
        assertEq(f1 + f2, 0, "no hour filled from a gap");
        RateUpDown.Round memory r = market.getRound(t);
        assertGt(r.median1, 1e15, "median below 0.1% APR");
        assertLt(r.median1, 5e17, "median above 50% APR");
        assertGt(r.median2, 1e15, "median below 0.1% APR");
        assertLt(r.median2, 5e17, "median above 50% APR");
    }

    /// @dev A settled gas-profile round: both days complete, no curve flag, and Down exactly when Day 2's median is at
    ///      least TIE_BAND below Day 1's (with falling rates it is never Up; how far it falls depends on the curve).
    function _assertSettledOnFullDays(RateUpDown market, uint256 t) internal view {
        RateUpDown.Round memory r = market.getRound(t);
        assertEq(r.filled1, 0);
        assertEq(r.filled2, 0);
        assertFalse(r.curveChanged, "live curve flagged as changed");
        RateUpDown.Outcome expected = r.median1 >= r.median2 + TIE_BAND
            ? RateUpDown.Outcome.Down
            : RateUpDown.Outcome.Tie;
        assertEq(uint8(r.outcome), uint8(expected), "outcome follows the medians");
        console.log("round settled, outcome (2 = Down, 3 = Tie):", uint8(r.outcome));
        console.log("  median hourly APR, Day 1 / Day 2 (bp):", r.median1 / 1e14, r.median2 / 1e14);
    }

    /// @dev The hourly rate RateUpDown derives for each of the first `count` hours after r0 is below the one before.
    function _assertRatesFall(RateUpDown market, uint256 r0, uint256 count) internal view {
        uint256 prev = type(uint256).max;
        (uint40 ta, uint160 ia, , , ) = market.checkpoints(r0);
        for (uint256 k = 1; k <= count; k++) {
            (uint40 tb, uint160 ib, , , ) = market.checkpoints(r0 + k * 1 hours);
            uint256 rate = ((uint256(ib) - ia) * YEAR * WAD) / (uint256(ia) * (tb - ta));
            assertLt(rate, prev, "hourly rate did not fall");
            (prev, ta, ia) = (rate, tb, ib);
        }
    }

    function _claimRefund(RateUpDown market, IERC20 tkn, address user, uint256 t, uint256 amount) internal {
        uint256 before = tkn.balanceOf(user);
        vm.prank(user);
        assertEq(market.claim(t), amount, "refund of the whole stake");
        assertEq(tkn.balanceOf(user) - before, amount);
    }

    /// @dev The keeper's run 30 seconds into hour k: records the checkpoint and settles nothing. Then Aave's rate drops.
    function _pokeHour(RateUpDown market, address token, uint256 r0, uint256 k) internal returns (uint256 used) {
        vm.warp(r0 + k * 1 hours + 30);
        (bool checkpointed, uint256 settled) = market.poke();
        used = _gas();
        assertTrue(checkpointed, "keeper recorded the hour");
        assertEq(settled, 0, "nothing due");
        _lowerRate(token);
    }

    function _betBothSides(RateUpDown market, uint256 at) internal {
        vm.warp(at);
        vm.prank(alice);
        market.bet(openRoundAt(block.timestamp), true, STAKE);
        vm.prank(bob);
        market.bet(openRoundAt(block.timestamp), false, STAKE);
    }

    /// @dev Sizes the hourly Aave supply that pushes the borrow rate down (any decrease will do), keeping the whole run
    ///      inside the reserve's supply cap, then funds the supplier and approves the pool.
    function _prepareSupplier(address token) internal {
        IAavePool.ReserveDataLegacy memory reserve = IAavePool(POOL).getReserveData(token);
        uint256 capTokens = (reserve.configuration.data >> 116) & ((1 << 36) - 1); // SUPPLY_CAP, whole tokens; 0 = none
        uint256 step = SUPPLY_STEP;
        if (capTokens != 0) {
            uint256 supplied = IERC20(reserve.aTokenAddress).totalSupply();
            uint256 cap = capTokens * 1e6;
            uint256 margin = supplied / 100; // interest and treasury accrual during the run
            uint256 room = cap > supplied + margin ? cap - supplied - margin : 0;
            if (room / GAS_HOURS < step) step = room / GAS_HOURS;
        }
        assertGe(step, MIN_SUPPLY_STEP, "supply cap leaves no room to lower the rate hourly; set MAINNET_FORK_BLOCK");
        supplyStep = step;
        deal(token, supplier, step * GAS_HOURS);
        vm.startPrank(supplier);
        IERC20(token).forceApprove(POOL, type(uint256).max);
        vm.stopPrank();
        console.log("Aave supply after each checkpoint (whole tokens):", step / 1e6);
    }

    function _lowerRate(address token) internal {
        vm.prank(supplier);
        IAaveSupply(POOL).supply(token, supplyStep, supplier, 0);
    }

    /// @dev True under `forge test --isolate`: a slot nothing writes reads cold twice only when each call is its own
    ///      transaction.
    function _isolated() internal returns (bool) {
        IsolationProbe probe = new IsolationProbe();
        probe.probe();
        uint256 first = _gas();
        probe.probe();
        return _gas() == first;
    }

    function _gas() internal view returns (uint256) {
        return vm.lastCallGas().gasTotalUsed;
    }

    function _max(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a : b;
    }

    function _logGas(GasReport memory g) internal pure {
        console.log("gas, bet that records the hour's checkpoint:", g.betRecords);
        console.log("gas, bet with nothing to record:", g.betPlain);
        console.log("gas, first bet of a round (starts it):", g.firstBet);
        console.log("gas, claim that records the checkpoint, settles and pays:", g.claimSettles);
        console.log("gas, poke, checkpoint only (max):", g.pokeCheckpoint);
        console.log("gas, poke, settle only (max):", g.pokeSettle);
        console.log("gas, poke, checkpoint + settle:", g.pokeBoth);
        console.log("gas, poke, nothing to do:", g.pokeNoop);
    }

    function _recordAddress(string memory record) internal view returns (address) {
        return vm.parseJsonAddress(vm.readFile(string.concat(vm.projectRoot(), "/", record)), ".address");
    }

    function _funded(RateUpDown market, IERC20 token, string memory name) internal returns (address user) {
        user = makeAddr(name);
        _fund(market, token, user);
    }

    /// @dev USDT's approve returns no bool (IERC20.approve would fail to decode it): forceApprove under one prank.
    function _fund(RateUpDown market, IERC20 token, address user) internal {
        deal(address(token), user, FUNDS);
        vm.startPrank(user);
        token.forceApprove(address(market), type(uint256).max);
        vm.stopPrank();
    }
}
