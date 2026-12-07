// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import "../../../interfaces/External.sol";

/// @notice Signed rate oracle — extends IRateOracle with EIP-712 N-of-M rate setting + admin.
///         Declared here rather than in `interfaces/External.sol` because `KairosOracle` is
///         its only implementer and lives outside the audited scope.
interface IKairosOracle is IRateOracle {
    function setRate(int256 newRate, uint256 deadline, bytes[] calldata signatures) external;
    function setMaxAge(uint256 newMaxAge) external;
    function setMaxRateChange(uint256 newMaxRateChange) external;
    function setRateBounds(int256 newMin, int256 newMax) external;
}

/**
 * @title KairosOracle
 * @notice Rate oracle with EIP-712 N-of-M signature verification for rate updates.
 *         Implements IKairosOracle so rate updates require cryptographic authorization
 *         from a quorum of authorized signers (e.g. AWS KMS, GCP KMS).
 *
 *         Signer management is timelocked to give LPs/users visibility into changes.
 *         Circuit breakers prevent erroneous rate updates.
 *
 * @dev Rates are stored in WAD format (18 decimals).
 */
contract KairosOracle is Ownable2Step, EIP712, IKairosOracle {
    using EnumerableSet for EnumerableSet.AddressSet;

    // ============ Constants ============

    bytes32 public constant RATE_UPDATE_TYPEHASH = keccak256(
        "RateUpdate(uint256 nonce,uint256 deadline,int256 newRate)"
    );

    uint256 public constant SIGNER_TIMELOCK = 2 days;

    // ============ Structs ============

    struct PendingSignerChange {
        address signer;
        bool isAddition;    // true = add, false = remove
        uint256 activationTime;
    }

    struct PendingThresholdChange {
        uint256 newThreshold;
        uint256 activationTime;
    }

    // ============ State ============

    /// @notice The current stored rate (WAD)
    int256 private _rate;

    /// @notice Timestamp of last rate update
    uint256 public updatedAt;

    /// @notice Human-readable description (e.g., "Aave USDC Borrow APR")
    string public description;

    /// @notice Maximum age in seconds before rate is considered stale
    uint256 public maxAgeSec;

    /// @notice Maximum absolute rate change allowed per update (WAD)
    uint256 public maxRateChangeWad;

    /// @notice Absolute upper bound for rates (WAD)
    int256 public maxRateBoundWad;

    /// @notice Absolute lower bound for rates (WAD)
    int256 public minRateBoundWad;

    /// @notice Set of authorized signers
    EnumerableSet.AddressSet private _signers;

    /// @notice Minimum number of valid signatures required to update the rate
    uint256 public requiredSignatures;

    /// @notice Global replay-protection nonce, incremented after each successful rate update
    uint256 public rateNonce;

    /// @notice Pending signer addition or removal (timelocked)
    PendingSignerChange public pendingSignerChange;

    /// @notice Pending threshold change (timelocked)
    PendingThresholdChange public pendingThresholdChange;

    // ============ Events ============

    event RateUpdated(int256 oldRate, int256 newRate);
    event MaxAgeUpdated(uint256 oldValue, uint256 newValue);
    event MaxRateChangeUpdated(uint256 oldValue, uint256 newValue);
    event RateBoundsUpdated(int256 oldMin, int256 newMin, int256 oldMax, int256 newMax);
    event SignerAdded(address indexed signer);
    event SignerRemoved(address indexed signer);
    event RequiredSignaturesUpdated(uint256 oldValue, uint256 newValue);
    event SignerChangeQueued(address indexed signer, bool isAddition, uint256 activationTime);
    event SignerChangeCancelled(address indexed signer, bool isAddition);
    event ThresholdChangeQueued(uint256 newThreshold, uint256 activationTime);
    event ThresholdChangeCancelled(uint256 cancelledThreshold);

    // ============ Errors ============

    error InvalidMaxAge();
    error InvalidBounds();
    error DeadlineExpired();
    error InsufficientSignatures(uint256 provided, uint256 required);
    error UnauthorizedSigner(address recovered);
    error DuplicateOrUnsortedSigner(address signer);
    error InvalidSignerAddress();
    error SignerAlreadyAuthorized(address signer);
    error SignerNotAuthorized(address signer);
    error InvalidRequiredSignatures();
    error NoPendingSignerChange();
    error NoPendingThresholdChange();
    error TimelockNotElapsed(uint256 activationTime);
    error NoSignersProvided();
    error RateExceedsBounds(int256 rate);
    error RateChangeTooLarge(int256 oldRate, int256 newRate, uint256 delta);

    // ============ Constructor ============

    /**
     * @param _description Human-readable oracle description
     * @param _maxAgeSec Maximum staleness window in seconds
     * @param _maxRateChangeWad Maximum absolute rate change per update (WAD)
     * @param _maxRateBoundWad Absolute upper rate bound (WAD)
     * @param _minRateBoundWad Absolute lower rate bound (WAD)
     * @param _initialSigners Array of initially authorized signer addresses
     * @param _requiredSignatures Minimum signatures required for rate updates
     */
    constructor(
        string memory _description,
        uint256 _maxAgeSec,
        uint256 _maxRateChangeWad,
        int256 _maxRateBoundWad,
        int256 _minRateBoundWad,
        address[] memory _initialSigners,
        uint256 _requiredSignatures
    ) Ownable(msg.sender) EIP712("KairosOracle", "1") {
        if (_maxAgeSec == 0) revert InvalidMaxAge();
        if (_maxRateBoundWad <= _minRateBoundWad) revert InvalidBounds();
        if (_initialSigners.length == 0) revert NoSignersProvided();
        if (_requiredSignatures == 0 || _requiredSignatures > _initialSigners.length) {
            revert InvalidRequiredSignatures();
        }

        description = _description;
        maxAgeSec = _maxAgeSec;
        maxRateChangeWad = _maxRateChangeWad;
        maxRateBoundWad = _maxRateBoundWad;
        minRateBoundWad = _minRateBoundWad;
        requiredSignatures = _requiredSignatures;

        for (uint256 i = 0; i < _initialSigners.length; i++) {
            if (_initialSigners[i] == address(0)) revert InvalidSignerAddress();
            if (!_signers.add(_initialSigners[i])) revert SignerAlreadyAuthorized(_initialSigners[i]);
            emit SignerAdded(_initialSigners[i]);
        }
    }

    // ============ IKairosOracle ============

    /**
     * @notice Update the reference rate with EIP-712 signatures from authorized signers.
     * @param newRate The new rate value (WAD)
     * @param deadline Timestamp after which the signatures are no longer valid
     * @param signatures Array of EIP-712 signatures from authorized signers (sorted by signer address)
     */
    function setRate(int256 newRate, uint256 deadline, bytes[] calldata signatures) external {
        if (block.timestamp > deadline) revert DeadlineExpired();

        if (signatures.length < requiredSignatures) {
            revert InsufficientSignatures(signatures.length, requiredSignatures);
        }

        // Compute EIP-712 digest
        bytes32 structHash = keccak256(abi.encode(
            RATE_UPDATE_TYPEHASH,
            rateNonce,
            deadline,
            newRate
        ));
        bytes32 digest = _hashTypedDataV4(structHash);

        // Verify signatures from distinct authorized signers (sorted ascending)
        address lastSigner = address(0);
        for (uint256 i = 0; i < signatures.length; i++) {
            address recovered = ECDSA.recover(digest, signatures[i]);
            if (!_signers.contains(recovered)) revert UnauthorizedSigner(recovered);
            if (recovered <= lastSigner) revert DuplicateOrUnsortedSigner(recovered);
            lastSigner = recovered;
        }

        // Increment nonce (replay protection)
        rateNonce++;

        // Circuit breakers
        if (newRate < minRateBoundWad || newRate > maxRateBoundWad) {
            revert RateExceedsBounds(newRate);
        }
        if (updatedAt > 0) {
            uint256 delta = _absDiff(newRate, _rate);
            if (delta > maxRateChangeWad) {
                revert RateChangeTooLarge(_rate, newRate, delta);
            }
        }

        // Store rate
        int256 oldRate = _rate;
        _rate = newRate;
        updatedAt = block.timestamp;

        emit RateUpdated(oldRate, newRate);
    }

    function setMaxAge(uint256 newMaxAge) external onlyOwner {
        if (newMaxAge == 0) revert InvalidMaxAge();
        uint256 oldValue = maxAgeSec;
        maxAgeSec = newMaxAge;
        emit MaxAgeUpdated(oldValue, newMaxAge);
    }

    function setMaxRateChange(uint256 newMaxRateChange) external onlyOwner {
        uint256 oldValue = maxRateChangeWad;
        maxRateChangeWad = newMaxRateChange;
        emit MaxRateChangeUpdated(oldValue, newMaxRateChange);
    }

    function setRateBounds(int256 newMin, int256 newMax) external onlyOwner {
        if (newMax <= newMin) revert InvalidBounds();
        int256 oldMin = minRateBoundWad;
        int256 oldMax = maxRateBoundWad;
        minRateBoundWad = newMin;
        maxRateBoundWad = newMax;
        emit RateBoundsUpdated(oldMin, newMin, oldMax, newMax);
    }

    // ============ IRateOracle ============

    function getRate() external view returns (int256 rate, bool isValid) {
        rate = _rate;
        // Return invalid if uninitialized, non-positive, or stale
        if (updatedAt == 0 || rate <= 0 || block.timestamp - updatedAt > maxAgeSec) {
            return (0, false);
        }
        return (rate, true);
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }

    // ============ View Functions ============

    /// @notice Returns the list of authorized signer addresses
    function getSigners() external view returns (address[] memory) {
        return _signers.values();
    }

    /// @notice Returns the number of authorized signers
    function signerCount() external view returns (uint256) {
        return _signers.length();
    }

    /// @notice Returns whether an address is an authorized signer
    function isSigner(address account) external view returns (bool) {
        return _signers.contains(account);
    }

    /// @notice Returns the EIP-712 domain separator for off-chain signature construction
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ============ Timelocked Signer Management ============

    /**
     * @notice Queue a new signer to be added after the timelock period
     * @param signer Address to authorize as a rate signer
     */
    function queueAddSigner(address signer) external onlyOwner {
        if (signer == address(0)) revert InvalidSignerAddress();
        if (_signers.contains(signer)) revert SignerAlreadyAuthorized(signer);

        uint256 activation = block.timestamp + SIGNER_TIMELOCK;
        pendingSignerChange = PendingSignerChange({
            signer: signer,
            isAddition: true,
            activationTime: activation
        });
        emit SignerChangeQueued(signer, true, activation);
    }

    /**
     * @notice Queue an existing signer to be removed after the timelock period
     * @param signer Address to deauthorize
     */
    function queueRemoveSigner(address signer) external onlyOwner {
        if (!_signers.contains(signer)) revert SignerNotAuthorized(signer);

        uint256 activation = block.timestamp + SIGNER_TIMELOCK;
        pendingSignerChange = PendingSignerChange({
            signer: signer,
            isAddition: false,
            activationTime: activation
        });
        emit SignerChangeQueued(signer, false, activation);
    }

    /**
     * @notice Execute the pending signer change after the timelock has elapsed
     */
    function activateSignerChange() external onlyOwner {
        PendingSignerChange memory pending = pendingSignerChange;
        if (pending.activationTime == 0) revert NoPendingSignerChange();
        if (block.timestamp < pending.activationTime) {
            revert TimelockNotElapsed(pending.activationTime);
        }

        if (pending.isAddition) {
            if (!_signers.add(pending.signer)) revert SignerAlreadyAuthorized(pending.signer);
            emit SignerAdded(pending.signer);
        } else {
            // Enforce: cannot remove if it would violate requiredSignatures
            if (_signers.length() - 1 < requiredSignatures) {
                revert InvalidRequiredSignatures();
            }
            if (!_signers.remove(pending.signer)) revert SignerNotAuthorized(pending.signer);
            emit SignerRemoved(pending.signer);
        }

        delete pendingSignerChange;
    }

    /// @notice Cancel the pending signer change
    function cancelSignerChange() external onlyOwner {
        PendingSignerChange memory pending = pendingSignerChange;
        if (pending.activationTime == 0) revert NoPendingSignerChange();
        emit SignerChangeCancelled(pending.signer, pending.isAddition);
        delete pendingSignerChange;
    }

    /**
     * @notice Queue a new required signatures threshold after the timelock period
     * @param newThreshold New minimum number of signatures required
     */
    function queueRequiredSignatures(uint256 newThreshold) external onlyOwner {
        if (newThreshold == 0 || newThreshold > _signers.length()) {
            revert InvalidRequiredSignatures();
        }

        uint256 activation = block.timestamp + SIGNER_TIMELOCK;
        pendingThresholdChange = PendingThresholdChange({
            newThreshold: newThreshold,
            activationTime: activation
        });
        emit ThresholdChangeQueued(newThreshold, activation);
    }

    /**
     * @notice Execute the pending threshold change after the timelock has elapsed
     */
    function activateRequiredSignatures() external onlyOwner {
        PendingThresholdChange memory pending = pendingThresholdChange;
        if (pending.activationTime == 0) revert NoPendingThresholdChange();
        if (block.timestamp < pending.activationTime) {
            revert TimelockNotElapsed(pending.activationTime);
        }

        // Re-validate at activation time (signers may have changed)
        if (pending.newThreshold == 0 || pending.newThreshold > _signers.length()) {
            revert InvalidRequiredSignatures();
        }

        uint256 oldValue = requiredSignatures;
        requiredSignatures = pending.newThreshold;
        emit RequiredSignaturesUpdated(oldValue, pending.newThreshold);

        delete pendingThresholdChange;
    }

    /// @notice Cancel the pending threshold change
    function cancelRequiredSignatures() external onlyOwner {
        PendingThresholdChange memory pending = pendingThresholdChange;
        if (pending.activationTime == 0) revert NoPendingThresholdChange();
        emit ThresholdChangeCancelled(pending.newThreshold);
        delete pendingThresholdChange;
    }

    // ============ Internal ============

    /// @notice Returns the absolute difference between two signed integers
    function _absDiff(int256 a, int256 b) internal pure returns (uint256) {
        return a > b ? uint256(a - b) : uint256(b - a);
    }
}
