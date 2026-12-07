// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { ERC165 } from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import { IERC165 } from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { IReceiver } from "./IReceiver.sol";

/**
 * @title CreReceiverAuth
 * @notice Who may deliver a Chainlink CRE report: only `forwarder`, and when `expectedWorkflowId` is
 *         nonzero, only reports whose metadata carries that workflow ID. Both change through a
 *         queue/activate timelock of `changeDelay`; a queued change must be activated within
 *         `ACTIVATION_WINDOW` of its activation time or be queued again. The owner can pause intake at
 *         once, since pausing only narrows who may report.
 * @dev A zero workflow ID accepts any workflow's report through `forwarder`. It serves
 *      `MockKeystoneForwarder` simulations, which send no metadata, and bootstrapping: a receiver
 *      deployed before its workflow starts unpinned and the owner pins the ID once the workflow is
 *      deployed. Only the constructor can leave a receiver unpinned; production receivers pin there.
 */
abstract contract CreReceiverAuth is Ownable2Step, Pausable, ERC165, IReceiver {
    uint256 public constant MAX_CHANGE_DELAY = 30 days;
    /// @notice How long a matured change stays activatable, so a change is never applied long after
    ///         its public notice. Same window as SwapStoreGovernor's.
    uint256 public constant ACTIVATION_WINDOW = 14 days;

    struct PendingForwarderChange {
        address forwarder;
        uint256 activationTime;
    }

    struct PendingWorkflowIdChange {
        bytes32 workflowId;
        uint256 activationTime;
    }

    uint256 public immutable changeDelay;

    address public forwarder;
    bytes32 public expectedWorkflowId;
    PendingForwarderChange public pendingForwarderChange;
    PendingWorkflowIdChange public pendingWorkflowIdChange;

    event ForwarderChangeQueued(address indexed forwarder, uint256 activationTime);
    event ForwarderChangeCancelled(address indexed forwarder);
    event ForwarderUpdated(address indexed previousForwarder, address indexed newForwarder);
    event WorkflowIdChangeQueued(bytes32 indexed workflowId, uint256 activationTime);
    event WorkflowIdChangeCancelled(bytes32 indexed workflowId);
    event WorkflowIdUpdated(bytes32 indexed previousWorkflowId, bytes32 indexed newWorkflowId);

    error ZeroAddress();
    error ZeroWorkflowId();
    error InvalidChangeDelay();
    error InvalidSender(address sender);
    error MetadataTooShort(uint256 length);
    error InvalidWorkflowId(bytes32 received);
    error ChangeAlreadyPending();
    error NoPendingChange();
    error TimelockNotElapsed(uint256 activationTime);
    error ChangeExpired(uint256 expiredAt);
    error RenounceDisabled();

    constructor(address _forwarder, bytes32 _expectedWorkflowId, uint256 _changeDelay, address _owner) Ownable(_owner) {
        if (_forwarder == address(0)) revert ZeroAddress();
        if (_changeDelay > MAX_CHANGE_DELAY) revert InvalidChangeDelay();
        forwarder = _forwarder;
        expectedWorkflowId = _expectedWorkflowId;
        changeDelay = _changeDelay;
        emit ForwarderUpdated(address(0), _forwarder);
        emit WorkflowIdUpdated(bytes32(0), _expectedWorkflowId);
    }

    /// @dev Reverts while paused, and unless the caller is the forwarder and, when pinned, the metadata's
    ///      workflow ID is accepted.
    function _authenticate(bytes calldata metadata) internal view {
        _requireNotPaused();
        if (msg.sender != forwarder) revert InvalidSender(msg.sender);
        bytes32 pinned = expectedWorkflowId;
        if (pinned == bytes32(0)) return;
        // Metadata is abi.encodePacked(bytes32 workflowId, bytes10 name, address owner[, bytes2 reportId]).
        if (metadata.length < 32) revert MetadataTooShort(metadata.length);
        bytes32 workflowId = bytes32(metadata[:32]);
        if (workflowId != pinned && !_alsoAccepts(workflowId)) revert InvalidWorkflowId(workflowId);
    }

    /// @dev Workflow IDs accepted besides the pinned one; none by default.
    function _alsoAccepts(bytes32) internal view virtual returns (bool) {
        return false;
    }

    /// @dev Reverts unless a change queued for `activationTime` can be activated now.
    function _requireActivatable(uint256 activationTime) internal view {
        if (activationTime == 0) revert NoPendingChange();
        if (block.timestamp < activationTime) revert TimelockNotElapsed(activationTime);
        if (block.timestamp > activationTime + ACTIVATION_WINDOW) {
            revert ChangeExpired(activationTime + ACTIVATION_WINDOW);
        }
    }

    /// @dev A pending change blocks a new one until it is activated, cancelled, or expired.
    function _requireNoLivePending(uint256 activationTime) internal view {
        if (activationTime != 0 && block.timestamp <= activationTime + ACTIVATION_WINDOW) {
            revert ChangeAlreadyPending();
        }
    }

    // ============ Pause ============

    /// @notice Rejects every report until unpaused. Immediate: it only narrows who may report.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Resumes intake under the current forwarder and workflow ID.
    function unpause() external onlyOwner {
        _unpause();
    }

    // ============ Timelocked forwarder ============

    function queueForwarderChange(address newForwarder) external onlyOwner {
        if (newForwarder == address(0)) revert ZeroAddress();
        _requireNoLivePending(pendingForwarderChange.activationTime);
        uint256 activation = block.timestamp + changeDelay;
        pendingForwarderChange = PendingForwarderChange({ forwarder: newForwarder, activationTime: activation });
        emit ForwarderChangeQueued(newForwarder, activation);
    }

    function activateForwarderChange() external onlyOwner {
        PendingForwarderChange memory pending = pendingForwarderChange;
        _requireActivatable(pending.activationTime);
        address previous = forwarder;
        forwarder = pending.forwarder;
        delete pendingForwarderChange;
        emit ForwarderUpdated(previous, pending.forwarder);
    }

    function cancelForwarderChange() external onlyOwner {
        PendingForwarderChange memory pending = pendingForwarderChange;
        if (pending.activationTime == 0) revert NoPendingChange();
        emit ForwarderChangeCancelled(pending.forwarder);
        delete pendingForwarderChange;
    }

    // ============ Timelocked workflow ID ============

    /// @notice Queues the workflow ID reports must carry. Never zero: unpinning would accept every workflow.
    function queueWorkflowIdChange(bytes32 newWorkflowId) external onlyOwner {
        if (newWorkflowId == bytes32(0)) revert ZeroWorkflowId();
        _requireNoLivePending(pendingWorkflowIdChange.activationTime);
        uint256 activation = block.timestamp + changeDelay;
        pendingWorkflowIdChange = PendingWorkflowIdChange({ workflowId: newWorkflowId, activationTime: activation });
        emit WorkflowIdChangeQueued(newWorkflowId, activation);
    }

    function activateWorkflowIdChange() public virtual onlyOwner {
        PendingWorkflowIdChange memory pending = pendingWorkflowIdChange;
        _requireActivatable(pending.activationTime);
        bytes32 previous = expectedWorkflowId;
        expectedWorkflowId = pending.workflowId;
        delete pendingWorkflowIdChange;
        emit WorkflowIdUpdated(previous, pending.workflowId);
    }

    function cancelWorkflowIdChange() external onlyOwner {
        PendingWorkflowIdChange memory pending = pendingWorkflowIdChange;
        if (pending.activationTime == 0) revert NoPendingChange();
        emit WorkflowIdChangeCancelled(pending.workflowId);
        delete pendingWorkflowIdChange;
    }

    // ============ Admin ============

    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    /// @inheritdoc ERC165
    function supportsInterface(bytes4 interfaceId) public view virtual override(ERC165, IERC165) returns (bool) {
        return interfaceId == type(IReceiver).interfaceId || super.supportsInterface(interfaceId);
    }
}
